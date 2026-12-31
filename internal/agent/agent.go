// Package agent manages Pi sidecar processes (Exh-m4ym, av-q3wo). Each chat
// session spawns one `pi --mode rpc` subprocess — Mario Zechner's agent
// harness speaking strict JSONL over stdin/stdout — loaded with only the
// jigsmith tools extension, so everything the model saves flows through the
// jigsmith HTTP API (the single write path). The user's decrypted provider key
// is handed to the subprocess through its environment and never appears in
// argv, page JS, or the datastore.
//
// A session is a mixture of two kinds of text and keeps them apart on purpose
// (av-e0yj). Instructions — the system prompt and the user's own messages —
// are authored by Jigsmith and by the person at the keyboard. Everything else
// (artifact sources, artifact titles, stored state, picked page elements) is
// untrusted: URL ingest stores remote pages verbatim, so a hostile page can end
// up writing it. Untrusted text never occupies the system or user role and
// never gets spliced into a sentence; it reaches the model only as the result
// of a tool the model calls, which the conversation's own structure marks as
// data. Containment, not that marking, is the actual wall: the session
// authenticates with an agentscope credential that reaches exactly one
// artifact.
package agent

import (
	"bufio"
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/momja/Jigsmith/internal/agentrun"
	"github.com/momja/Jigsmith/internal/agentscope"
	"github.com/momja/Jigsmith/internal/store"
)

//go:embed ext/jigsmith.ts ext/codemode.ts ext/edit.ts ext/guard.ts ext/source-context.ts ext/questions.ts ext/api-connectors.ts ext/permissions.ts ext/theme.ts ext/clock.ts ext/prompts/*.tmpl
var extFS embed.FS

// Config for the Manager.
type Config struct {
	// Runner starts each session's Pi. Nil runs PiBin on this machine, with
	// one scratch directory per session under WorkRoot.
	Runner     agentrun.Runner
	PiBin      string // pi executable, e.g. "pi"
	WorkRoot   string
	APIBaseURL string // jigsmith app origin the extension calls back into
	// Credentials mints each session's scoped API token. Required: the
	// sidecar authenticates with a per-session grant, never the operator's
	// service token (av-e0yj).
	Credentials  *agentscope.Registry
	MockLLMURL   string // when set, sessions may use the "jigsmith-mock" provider
	IdleTimeout  time.Duration
	SystemPrompt string // optional override of the role prompt; empty uses the default
	// ThinkingLevel is the instance baseline for new and resumed sessions.
	// Empty defaults to medium. BYOK owners may override it in CreateOpts.
	ThinkingLevel string
	// HideModelIdentity strips the provider/model identifiers out of Pi's
	// event stream and persisted transcripts (av-siqf). It is set when the
	// instance supplies the credential itself, where the model is not the
	// user's to know; a BYOK instance leaves it off, because there the
	// identifiers describe a key the caller typed. See redact.go.
	HideModelIdentity bool
	// Guardrail, when set, loads ext/guard.ts into every session to screen
	// each user message for usage-policy violations on its own model (av-gust).
	Guardrail *Guardrail
	// MaxSessions bounds processes across every owner, including startup. Zero
	// uses DefaultMaxSessions.
	MaxSessions int
	// Caps are the operator's spend ceilings (av-99f4), enforced for
	// platform-paid sessions only. The zero value enforces nothing.
	Caps SpendCaps
	// MaxRequestBodyBytes is the largest request body the jigsmith API
	// accepts (av-ombn), handed to the extension as JIGSMITH_MAX_BODY_BYTES so
	// a tool refuses an oversized write before sending it, with a message the
	// model can act on. The API's 413 stays the enforcement; this only makes
	// the failure legible. Zero passes nothing, and the extension then learns
	// of the limit from the 413 alone.
	MaxRequestBodyBytes int64
	// InferenceKinds names the window.jigsmith.ai kinds this instance offers
	// artifacts ("complete", "decide"; agentguidance.KindComplete/KindDecide),
	// so the system prompt teaches exactly those (Exh-15tf). Empty says nothing
	// about AI. Any other value is a programming error and panics at session
	// creation.
	InferenceKinds []string
}

// providerEnv maps a provider name to the env var pi reads its key from.
var providerEnv = map[string]string{
	"anthropic":     "ANTHROPIC_API_KEY",
	"openai":        "OPENAI_API_KEY",
	"google":        "GEMINI_API_KEY",
	"openrouter":    "OPENROUTER_API_KEY",
	"opencode-go":   "OPENCODE_API_KEY",
	"jigsmith-mock": "JIGSMITH_MOCK_API_KEY",
}

// KnownProvider reports whether the manager can route a key to provider.
func KnownProvider(p string) bool { _, ok := providerEnv[p]; return ok }

// MaxOwnerSessions is how many sessions one owner may hold open at once
// (av-99f4). It is what makes the spend-cap overshoot bound finite: at most
// one full run per open session, so at most MaxOwnerSessions runs past the
// budget. Widget-generate sessions count like any other.
const MaxOwnerSessions = 10

// DefaultMaxSessions bounds processes when Config.MaxSessions does not.
const DefaultMaxSessions = 32

var ErrInstanceSessionLimit = errors.New("this instance has reached its agent process limit — close a conversation or try again shortly")

// ErrSessionLimit is Create refusing: the owner is at MaxOwnerSessions and
// every one of them is mid-run. Its message is what the user sees, so it says
// what to do — close one, or wait for a running one to finish.
var ErrSessionLimit = fmt.Errorf("this instance keeps at most %d agent conversations open per account, and all of yours are busy — close one or wait for a running one to finish", MaxOwnerSessions)

// agentStore is the persistence surface used by the manager.
type agentStore interface {
	SaveTranscript(ctx context.Context, ownerID int64, t store.Transcript) error
	GetTranscript(ctx context.Context, ownerID int64, artifactID, sessionID string) (*store.Transcript, error)
	SetTranscriptStatePrivate(ctx context.Context, ownerID int64, artifactID, sessionID string, private bool) error
	SetTranscriptThemeChoices(ctx context.Context, ownerID int64, artifactID, sessionID, title, choices string) error
	SetArtifactLookAndThemeChoices(ctx context.Context, ownerID store.OwnerID, artifactID, sessionID, title, look, choices string) error
	RecordAgentUsage(ctx context.Context, u store.AgentUsage) error
	OwnerAgentSpend(ctx context.Context, ownerID int64, since time.Time) (store.UsageTotals, error)
	SessionAgentSpend(ctx context.Context, ownerID int64, sessionID string) (store.UsageTotals, error)
	InstanceAgentSpend(ctx context.Context, since time.Time) (store.UsageTotals, error)
}

// Manager owns all live sessions.
type Manager struct {
	cfg        Config
	st         agentStore
	extensions map[string]string // every extension file, by the name Pi's loader resolves

	mu             sync.Mutex
	idleQuestions  map[string]idleQuestion
	sessions       map[string]*Session
	processOwners  map[int64]int
	processCount   int
	starting       map[string]bool   // conversation identities reserved before loading history
	startingThemes map[string]bool   // artifacts whose theme update is starting
	previewPeriods map[string]string // continuity of the artifact's privacy default
	privacyWrites  map[string]int    // saves awaiting commit or notification, by artifact
}

// New starts the idle reaper.
func New(cfg Config, st agentStore) (*Manager, error) {
	if cfg.Credentials == nil {
		return nil, fmt.Errorf("agent manager needs a credential registry")
	}
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = 30 * time.Minute
	}
	if cfg.ThinkingLevel == "" {
		cfg.ThinkingLevel = DefaultThinkingLevel
	}
	if cfg.MaxSessions == 0 {
		cfg.MaxSessions = DefaultMaxSessions
	}
	extensions, err := extensionFiles()
	if err != nil {
		return nil, err
	}
	m := &Manager{cfg: cfg, st: st, extensions: extensions, sessions: map[string]*Session{}}
	go m.reap()
	return m, nil
}

// runner is where sessions run.
func (m *Manager) runner() agentrun.Runner {
	if m.cfg.Runner != nil {
		return m.cfg.Runner
	}
	return agentrun.Local{PiBin: m.cfg.PiBin, Root: m.cfg.WorkRoot}
}

// The extensions a session can load. Their relative imports, and the prompts
// guard.ts reads, sit beside them.
const (
	jigsmithExtension = "jigsmith.ts"
	guardExtension    = "guard.ts"
	// codemodeExtension is Pi's tool registered with its model bridge off
	// (Exh-9sy8): the sandbox may compute, and may not call a provider. It
	// replaces `builtin:codemode`, which always exposes `models`.
	codemodeExtension = "codemode.ts"
)

// extensionFiles reads every embedded extension file, named relative to ext/.
func extensionFiles() (map[string]string, error) {
	files := map[string]string{}
	err := fs.WalkDir(extFS, "ext", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		content, err := extFS.ReadFile(name)
		files[strings.TrimPrefix(name, "ext/")] = string(content)
		return err
	})
	return files, err
}

// materializeExtPrompts writes the extension's prompt templates to dir.
func materializeExtPrompts(dir string) error {
	entries, err := extFS.ReadDir("ext/prompts")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create extension prompts dir: %w", err)
	}
	for _, e := range entries {
		src, err := extFS.ReadFile("ext/prompts/" + e.Name())
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, e.Name()), src, 0o644); err != nil {
			return fmt.Errorf("materialize extension prompt %s: %w", e.Name(), err)
		}
	}
	return nil
}

// ImageContent is one inline image attached to a prompt, in Pi's RPC shape.
type ImageContent struct {
	Type     string `json:"type"` // always "image"
	Data     string `json:"data"` // base64, no data: prefix
	MimeType string `json:"mimeType"`
}

// CreateOpts describes a new session.
type CreateOpts struct {
	// IdleQuestionStream binds a browser restart to the exact reaped process.
	IdleQuestionStream string
	// MobileDeviceID is set by the foreground authorization layer only.
	MobileDeviceID string
	OwnerID        int64
	Provider       string
	Model          string
	APIKey         string // decrypted, handed to the subprocess env only
	// ThinkingLevel is the BYOK owner's preference; empty uses the instance
	// baseline. Platform-paid sessions always use the instance baseline.
	ThinkingLevel string
	// Platform facts are opt-in; a zero-value session must not promise a relay
	// or register tools for connector support the operator has not enabled.
	HostedActions       bool
	NetworkRelayEnabled bool
	ConnectionsEnabled  bool
	// ArtifactID non-empty means modify mode: the session is scoped to that
	// artifact, and the agent reads its source with get_artifact — nothing about
	// the artifact is put in the prompt, because a URL-ingested artifact carries
	// the remote page's title and markup verbatim and untrusted text reaches the
	// model only as a tool result. Empty means create mode — the session binds
	// to whatever its first create returns.
	ArtifactID string
	// WidgetOnly scopes the session to building this artifact's gallery
	// widget and nothing else (av-fafu) — the one-shot sessions behind the
	// edit page's "Generate widget" button. It exists because the ordinary
	// edit-an-artifact instruction tells the model to save with
	// write_artifact, which is exactly the wrong thing here: the artifact's
	// own source must not change.
	WidgetOnly bool
	// HomeOnly narrows a one-shot job to the native Home Screen definition.
	HomeOnly bool
	// ThemeUpdate runs a background source edit without interactive tools.
	ThemeUpdate bool
	// PlatformPaid marks a session running on the instance's own credential
	// (av-siqf) rather than a BYO key: it is who the provider bills, and so
	// the one question av-99f4's enforcement keys off (a BYO-key session
	// spends its owner's money and is never limited here). Recorded on the
	// usage rows as paid_by either way (av-2yws).
	PlatformPaid bool
	// ResumeSessionID continues a conversation kept earlier instead of starting one
	// (av-b4yh). The session takes the conversation's identity — same id, so the
	// same stored record keeps growing, the same label on the versions it
	// writes, and the same usage ledger entry its spend ceiling counts — and Pi
	// starts from the stored session file, so the model has the conversation as
	// it was. The prompt is the current one, not the stored one: an instruction
	// improved since is in force, and the file's copy is not replayed.
	// Everything else about the session is as for any other: a fresh
	// credential, the owner's current key, the artifact as it is now.
	ResumeSessionID string
}

// ErrSessionLive means a resume named a conversation that already has a live
// session. The API answers a request for a live conversation with that session,
// so this is only what losing a race for the same conversation looks like.
var ErrSessionLive = errors.New("that conversation is already running")

// Create decrypted-key session: spawns the pi subprocess and starts its reader.
func (m *Manager) Create(ctx context.Context, opts CreateOpts) (*Session, error) {
	widget := opts.WidgetOnly || opts.HomeOnly
	if (opts.WidgetOnly && opts.HomeOnly) || (widget && opts.ThemeUpdate) {
		return nil, fmt.Errorf("a one-shot session can only target one document")
	}
	if (widget || opts.ThemeUpdate) && (opts.ArtifactID == "" || opts.ResumeSessionID != "") {
		return nil, fmt.Errorf("one-shot generation needs a single existing document and a new session")
	}
	envKey, ok := providerEnv[opts.Provider]
	if !ok {
		return nil, fmt.Errorf("unsupported provider %q", opts.Provider)
	}
	if opts.Provider == "jigsmith-mock" && m.cfg.MockLLMURL == "" {
		return nil, fmt.Errorf("mock provider is not enabled on this server")
	}
	var resume *store.Transcript
	var interrupted idleQuestion
	if opts.ResumeSessionID != "" {
		// Claim the identity before reading either history or its usage seed.
		// A snapshot read by the caller can already be stale by the time the
		// preceding process finishes saving and releases this conversation.
		if !m.reserveConversation(opts.ResumeSessionID) {
			return nil, ErrSessionLive
		}
		defer m.releaseConversationStart(opts.ResumeSessionID)
		if opts.IdleQuestionStream != "" {
			m.mu.Lock()
			interrupted = m.idleQuestions[opts.ResumeSessionID]
			m.mu.Unlock()
			if !interrupted.matches(opts) {
				return nil, ErrSessionLive
			}
		}
		var err error
		resume, err = m.st.GetTranscript(ctx, opts.OwnerID, opts.ArtifactID, opts.ResumeSessionID)
		if err != nil {
			return nil, fmt.Errorf("read the conversation to resume: %w", err)
		}
		// Committing a theme can create a row before the first settled
		// turn. Only a verified idle restart may use that row as metadata.
		if interrupted.stream == "" && (resume == nil || !resume.Resumable) {
			return nil, fmt.Errorf("conversation is no longer available to resume")
		}
	}
	if opts.ThemeUpdate {
		release, ok := m.reserveThemeUpdate(opts.OwnerID, opts.ArtifactID)
		if !ok {
			return nil, ErrThemeUpdateRunning
		}
		defer release()
	}
	releaseProcess, err := m.reserveProcess(ctx, opts.OwnerID)
	if err != nil {
		return nil, err
	}
	spawned := false
	defer func() {
		if !spawned {
			releaseProcess()
		}
	}()

	id := uuid.New().String()
	if interrupted.stream != "" {
		id = opts.ResumeSessionID
	}
	var baseline []TranscriptMessage
	title := ""
	var recorded store.UsageTotals
	if resume != nil {
		id, title = resume.SessionID, resume.Title
		baseline = Messages(resume)
		// Pi's own totals count the whole conversation, the turns before this
		// process included, and every settle reconciles the ledger against
		// them (usage.go). The ledger already holds those turns, so this
		// process's count of what is recorded starts from them — from zero the
		// first settle would record them a second time.
		var err error
		if recorded, err = m.st.SessionAgentSpend(ctx, opts.OwnerID, id); err != nil {
			return nil, fmt.Errorf("read the conversation's recorded usage: %w", err)
		}
	}
	streamID := uuid.New().String()

	// The credential is what actually confines this session: it resolves to
	// (owner, artifact) and the API refuses everything else. The subprocess
	// never sees the operator's service token (av-e0yj).
	var document string
	if opts.WidgetOnly {
		document = agentscope.Gallery
	}
	if opts.HomeOnly {
		document = agentscope.Home
	}
	if opts.ThemeUpdate {
		document = agentscope.ThemeSource
	}
	grant, err := m.cfg.Credentials.IssueSession(opts.OwnerID, opts.ArtifactID, id, document, opts.MobileDeviceID)
	if err != nil {
		return nil, err
	}
	defer func() {
		if !spawned {
			m.cfg.Credentials.Revoke(grant) // no live process ⇒ no live token
		}
	}()
	// A continued conversation is held to the choice it made about saved data
	// (Exh-uf6a), not to whatever the artifact's setting now is. The choice
	// belongs to Modify: continued from the native app, which has no toggle, the
	// conversation follows the setting, and its saves leave the choice kept.
	if resume != nil && resume.StatePrivate != nil && opts.MobileDeviceID == "" {
		grant.SetStatePrivate(*resume.StatePrivate)
	}
	if interrupted.private != nil {
		grant.SetStatePrivate(*interrupted.private)
	}
	sysPrompt := buildSystemPrompt(m.cfg.SystemPrompt, m.cfg.InferenceKinds, opts)
	history, resumeNotice := "", ""
	if resume != nil && resume.Resumable {
		// What the database holds is the conversation as of its last settled
		// turn, which is the right place to resume from: a turn that was still
		// running when the last session ended never finished, and is not
		// something to continue.
		history = resume.SessionFile
		resumeNotice = resumedNotice
	}

	if interrupted.stream != "" {
		resumeNotice = interruptedNotice + "\n\n" + resumedNotice
	}

	var extensions, args []string
	if document == "" {
		// Computation (Exh-9sy8): codemode runs a JavaScript script in a QuickJS
		// sandbox with no filesystem, network, or timers, so the agent can
		// convert, hash, sum and parse exactly instead of in its head. The
		// extension registers it with `models: false`, so a
		// script cannot call a provider; --tools activates a tool registered
		// inactive. Its scripts reach the artifact only through these same
		// tools, so the single write path and the scoped credential are
		// unchanged.
		extensions = append(extensions, codemodeExtension)
		args = append(args, "--tools", "+codemode")
	}
	extensions = append(extensions, jigsmithExtension)
	args = append(args, "--system-prompt", sysPrompt)
	// Since Pi 1.0, --provider requires --model. Without a model, omit both:
	// Pi 0.99.1 ignored --provider in that case and selected its authenticated
	// default. The isolated environment below still supplies only this key.
	if opts.Model != "" {
		args = append(args, "--provider", opts.Provider, "--model", opts.Model)
	}
	thinkingLevel := m.cfg.ThinkingLevel
	if !opts.PlatformPaid && opts.ThinkingLevel != "" {
		thinkingLevel = opts.ThinkingLevel
	}
	args = append(args, "--thinking", thinkingLevel)
	if m.cfg.Guardrail != nil {
		extensions = append(extensions, guardExtension)
	}

	// The callback contract and exactly one provider key. The runner adds
	// nothing of its own machine's but PATH and LANG.
	env := map[string]string{
		"JIGSMITH_API_URL": m.cfg.APIBaseURL,
		// Scoped to this session's artifact, not the service token.
		"JIGSMITH_TOKEN": grant.Token(),
		// The tools' target, so none of them needs an id parameter.
		"JIGSMITH_ARTIFACT_ID": opts.ArtifactID,
		"JIGSMITH_SESSION_ID":  id,
		envKey:                 opts.APIKey,
	}
	if m.cfg.MockLLMURL != "" {
		env["JIGSMITH_MOCK_LLM_URL"] = m.cfg.MockLLMURL
	}
	if grant.Scope().Modify {
		env["JIGSMITH_MODIFY"] = "1"
	}
	if opts.MobileDeviceID != "" {
		env["JIGSMITH_MOBILE"] = "1"
	}
	if widget {
		env["JIGSMITH_WIDGET_ONLY"] = "1"
		env["JIGSMITH_WIDGET_DOCUMENT"] = document
	} else if opts.ThemeUpdate {
		env["JIGSMITH_THEME_UPDATE"] = "1"
	} else if opts.HostedActions {
		env["JIGSMITH_HOSTED_ACTIONS"] = "1"
	}
	if opts.ConnectionsEnabled && opts.NetworkRelayEnabled && document == "" {
		env["JIGSMITH_CONNECTIONS_ENABLED"] = "1"
	}
	if m.cfg.MaxRequestBodyBytes > 0 {
		env["JIGSMITH_MAX_BODY_BYTES"] = strconv.FormatInt(m.cfg.MaxRequestBodyBytes, 10)
	}
	if m.cfg.Guardrail != nil {
		for _, entry := range m.cfg.Guardrail.env() {
			name, value, _ := strings.Cut(entry, "=")
			env[name] = value
		}
	}

	process, err := m.runner().Start(ctx, agentrun.Spec{
		SessionID:  id,
		Files:      m.extensions,
		Extensions: extensions,
		Args:       args,
		Env:        env,
		// Where get_selection and get_current_time find what Prompt writes.
		FileEnv: map[string]string{
			"JIGSMITH_SELECTION_FILE": selectionFile,
			"JIGSMITH_TIME_ZONE_FILE": timeZoneFile,
		},
		History: history,
	})
	if errors.Is(err, agentrun.ErrBusy) {
		return nil, ErrInstanceSessionLimit
	}
	if err != nil {
		return nil, err
	}
	spawned = true

	s := &Session{
		ID:                id,
		OwnerID:           opts.OwnerID,
		StreamID:          streamID,
		StartedAt:         time.Now(),
		provider:          opts.Provider,
		model:             opts.Model,
		paidBy:            paidByFor(opts.PlatformPaid),
		title:             title,
		resumeNotice:      resumeNotice,
		usageRecorded:     recorded,
		committedThemes:   initialCommittedThemes(resume),
		readDone:          make(chan struct{}),
		processExited:     make(chan struct{}),
		grant:             grant,
		hideModelIdentity: m.cfg.HideModelIdentity,
		mgr:               m,
		process:           process,
		stdin:             process.Stdin(),
		subs:              map[*eventSubscriber]struct{}{},
		pending:           map[string]chan rpcResponse{},
		done:              make(chan struct{}),
		lastActive:        time.Now(),
		prepared:          true,

		transcriptBaseline: baseline,
		mobile:             newMobileObserver(opts.MobileDeviceID, baseline),
	}
	s.preparationTimer = time.AfterFunc(PreparedSessionLifetime, s.expirePreparation)
	// Publish the session before its process-exit cleanup can retire it. That
	// cleanup takes the same mutex, including when Pi exits during startup.
	m.mu.Lock()
	go s.readLoop(process.Stdout())
	go m.leaveDrainingWorker(s)
	go func() {
		process.Wait()
		releaseProcess()
		close(s.processExited)
		m.cfg.Credentials.Revoke(grant)
		// What Pi printed last still carries usage and events to record, so
		// the session closes only after it has been read.
		<-s.readDone
		s.finish()
	}()

	if _, live := m.sessions[id]; live {
		m.mu.Unlock()
		s.kill()
		return nil, ErrSessionLive
	}
	delete(m.idleQuestions, id)
	m.sessions[id] = s
	m.mu.Unlock()
	slog.InfoContext(ctx, "agent session started",
		slog.String("session_id", id),
		slog.String("provider", opts.Provider),
		slog.String("model", opts.Model),
		slog.String("artifact_id", opts.ArtifactID),
		slog.Bool("resumed", resume != nil),
	)
	return s, nil
}

// reserveConversation excludes both a process draining its final writes and a
// competing startup. The global mutex protects only registry operations, never
// database reads, process startup, or waiting for persistence.
func (m *Manager) reserveConversation(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[id] != nil || m.starting[id] {
		return false
	}
	if m.starting == nil {
		m.starting = make(map[string]bool)
	}
	m.starting[id] = true
	return true
}

func (m *Manager) releaseConversationStart(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.starting, id)
}

// Get returns one of ownerID's live sessions, or nil.
//
// The owner is a *parameter* rather than something the caller compares
// afterwards, for the reason av-ep8k made owner_id a predicate inside every
// Store query instead of a pre-check in every handler: a predicate a caller can
// forget is a predicate that gets forgotten. This registry is the one piece of
// per-owner state in the service that SQL never sees, so it was the one place
// av-ep8k's sweep could not reach — and it held a *live, credentialed* object,
// which is worse than a row. A stranger holding a session id could steer
// somebody else's agent, and the tool calls that followed ran on the victim's
// own scoped credential (§5.1), writing into the victim's artifact.
//
// A session belonging to another owner is therefore not "found and refused", it
// is simply not found: that is what lets the routes above answer a stranger
// exactly as they answer a session id that was never issued, rather than
// becoming an oracle over which ids are live.
//
// Owner 0 — a request nobody attributed (api.noOwner) — matches nothing here
// for the same reason it matches no row: owner ids start at 1.
func (m *Manager) Get(ownerID int64, id string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.sessions[id]
	if s == nil || s.OwnerID != ownerID {
		return nil
	}
	s.mu.Lock()
	closed := s.closed || s.stopping
	s.mu.Unlock()
	if closed {
		return nil
	}
	return s
}

// ModifySession returns the live browser conversation that issued this
// credential. A resumed conversation can reuse its ID, never its grant.
func (m *Manager) ModifySession(grant *agentscope.Grant) *Session {
	if m == nil || grant == nil || !grant.Scope().Modify {
		return nil
	}
	s := m.Get(grant.Scope().OwnerID, grant.SessionID())
	if s == nil || s.grant != grant {
		return nil
	}
	return s
}

// Close terminates one of ownerID's sessions. Its identity stays reserved until
// the reader and final persistence finish. Scoped for the
// same reason Get is, and more sharply: closing kills a subprocess, so an
// unscoped Close is a one-request denial of service against anybody whose
// session id leaks. Another owner's id is a no-op.
func (m *Manager) Close(ownerID int64, id string) {
	m.closeMatching(ownerID, id, nil)
}

// CloseProcess ends only the session the request checked, even if its
// conversation has been reopened in another process in the meantime.
func (m *Manager) CloseProcess(session *Session) {
	m.closeMatching(session.OwnerID, session.ID, session)
}

func (m *Manager) closeMatching(ownerID int64, id string, expected *Session) {
	m.mu.Lock()
	s := m.sessions[id]
	if s != nil && s.OwnerID == ownerID && (expected == nil || expected == s) {
		s.markStopping()
	} else {
		s = nil
	}
	m.mu.Unlock()
	if s != nil {
		s.kill()
	}
}

// reserveProcess counts startup and live processes under one mutex. Capacity
// is returned only after Wait reaps the process, before final persistence.
func (m *Manager) reserveProcess(ctx context.Context, ownerID int64) (func(), error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		m.mu.Lock()
		if m.processOwners == nil {
			m.processOwners = make(map[int64]int)
		}
		if m.processOwners[ownerID] < MaxOwnerSessions && m.processCount < m.cfg.MaxSessions {
			m.processOwners[ownerID]++
			m.processCount++
			m.mu.Unlock()
			return func() {
				m.mu.Lock()
				m.processOwners[ownerID]--
				if m.processOwners[ownerID] == 0 {
					delete(m.processOwners, ownerID)
				}
				m.processCount--
				m.mu.Unlock()
			}, nil
		}
		refusal := ErrSessionLimit
		if m.processOwners[ownerID] < MaxOwnerSessions {
			refusal = ErrInstanceSessionLimit
		}
		_, oldest := m.ownerSessionsLocked(ownerID, "")
		if oldest == nil {
			m.mu.Unlock()
			return nil, refusal
		}
		oldest.mu.Lock()
		if oldest.streaming || oldest.closed || oldest.stopping {
			oldest.mu.Unlock()
			m.mu.Unlock()
			continue
		}
		oldest.stopping = true
		oldest.mu.Unlock()
		m.mu.Unlock()
		oldest.kill()
		select {
		case <-oldest.processExited:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// ArtifactStatePrivateChanged reaches the live conversations on an artifact
// whose owner just changed its saved-data default (Exh-uf6a).
func (m *Manager) ArtifactStatePrivateChanged(ownerID int64, artifactID string, artifactDefault func() (bool, error)) {
	m.mu.Lock()
	delete(m.previewPeriods, artifactID)
	var affected []*Session
	for _, s := range m.sessions {
		if s.OwnerID == ownerID && s.ArtifactID() == artifactID {
			affected = append(affected, s)
		}
	}
	m.mu.Unlock()
	for _, s := range affected {
		s.artifactStatePrivateChanged(artifactDefault)
	}
}

// ownerSessionsLocked counts ownerID's open sessions and finds the oldest
// idle one (not streaming) among them, excluding skipID. Caller holds m.mu.
func (m *Manager) ownerSessionsLocked(ownerID int64, skipID string) (count int, oldestIdle *Session) {
	var oldestAt time.Time
	for _, s := range m.sessions {
		if s.OwnerID != ownerID || s.ID == skipID {
			continue
		}
		s.mu.Lock()
		if s.closed || s.stopping {
			s.mu.Unlock()
			continue
		}
		count++
		idle := !s.streaming
		last := s.lastActive
		s.mu.Unlock()
		if !idle {
			continue
		}
		if oldestIdle == nil || last.Before(oldestAt) {
			oldestIdle, oldestAt = s, last
		}
	}
	return count, oldestIdle
}

// reap closes sessions idle longer than the configured timeout.
func (m *Manager) reap() {
	for range time.Tick(time.Minute) {
		m.ReapIdleBefore(time.Now().Add(-m.cfg.IdleTimeout))
	}
}

// ReapIdleBefore releases idle processes last active before the cutoff.
func (m *Manager) ReapIdleBefore(cutoff time.Time) {
	m.reapIdle(cutoff, nil)
}

// drainPoll is how often a session on a draining worker is checked for a pause.
const drainPoll = time.Second

// leaveDrainingWorker ends s at its next pause once its worker is shutting
// down. The conversation then continues on another worker, as after any idle
// close, instead of being cut off in the middle of a turn.
func (m *Manager) leaveDrainingWorker(s *Session) {
	select {
	case <-s.process.Draining():
	case <-s.done:
		return
	}
	ticker := time.NewTicker(drainPoll)
	defer ticker.Stop()
	for {
		m.reapIdle(time.Now(), s)
		select {
		case <-ticker.C:
		case <-s.done:
			return
		}
	}
}

// reapIdle releases idle processes, or only the given one.
func (m *Manager) reapIdle(cutoff time.Time, only *Session) {
	m.mu.Lock()
	for id, q := range m.idleQuestions {
		if time.Now().After(q.until) {
			delete(m.idleQuestions, id)
		}
	}
	type expiredSession struct {
		session  *Session
		question string
	}
	var stale []expiredSession
	for _, s := range m.sessions {
		if only != nil && s != only {
			continue
		}
		s.mu.Lock()
		// A model waiting on a person is not doing work. If the browser
		// disappears without delivering pagehide, this session must still
		// expire instead of holding a subprocess and an owner slot forever.
		// A prompt still being screened is about to become work.
		idle := !s.closed && !s.stopping && !s.promptInFlight && s.lastActive.Before(cutoff) && (!s.streaming || s.hasPendingInteractions())
		if idle {
			for _, i := range s.interactions {
				if i.resolving {
					idle = false
					break
				}
			}
		}
		if idle {
			stale = append(stale, expiredSession{s, m.rememberQuestion(s)})
			s.stopping = true
		}
		s.mu.Unlock()
	}
	m.mu.Unlock()
	for _, expired := range stale {
		s := expired.session
		if expired.question != "" {
			event, _ := json.Marshal(map[string]string{"type": "jigsmith_question_paused", "requestId": expired.question})
			s.broadcast(event)
		}
		slog.Info("reaping idle agent session", slog.String("session_id", s.ID))
		s.kill()
	}
}

// PreparedSessionLifetime bounds unclaimed sidecars even when the browser
// disappears before it receives their startup response.
const PreparedSessionLifetime = 90 * time.Second

func (s *Session) expirePreparation() {
	s.mu.Lock()
	expired := s.prepared && !s.closed && !s.stopping
	if expired && s.promptInFlight {
		s.preparationExpired = true
		s.mu.Unlock()
		return
	}
	if expired {
		s.stopping = true
	}
	s.mu.Unlock()
	if expired {
		s.kill()
	}
}

// Finish admission after the input guard has answered. A prompt admitted near
// the preparation deadline gets to finish screening, but a refusal cannot
// extend that deadline or claim the normal idle lifetime.
func (s *Session) finishPromptAdmission() {
	s.mu.Lock()
	s.promptInFlight = false
	expired := s.prepared && s.preparationExpired
	s.mu.Unlock()
	if expired {
		s.expirePreparation()
	}
}

// Session is one live pi subprocess plus its event fanout.
type Session struct {
	historyPrompt  json.RawMessage
	historyHead    int
	historyReplies []string
	ID             string
	OwnerID        int64

	// StreamID identifies this process. A conversation ID can be reused when
	// History starts a new process, whose events begin again at sequence 1.
	StreamID           string
	StartedAt          time.Time
	mobile             *mobileObserver
	transcriptBaseline []TranscriptMessage

	// provider and model are the configured credential's, kept for the usage
	// ledger (av-2yws) — rows record what spent the money even though
	// platform mode strips it from everything a user sees. paidBy is who the
	// provider bills: PaidByPlatform for the instance's credential, PaidByUser
	// for a BYO key.
	provider string
	model    string
	paidBy   string

	// Persistence runs off the read loop. Its gate orders writes by
	// persistedSequence, and the process is released after all of them.
	persistGate       chan struct{} // persistence admission gate; guarded by mu
	persistedSequence uint64
	// privacyRevision counts this process's changes to the conversation's
	// saved-data choice (Exh-uf6a), under mu, so pages can order reports.
	privacyRevision uint64
	persisting      sync.WaitGroup
	// activeDecisions covers admitted ResolveInteraction work through its
	// persistence, so teardown never releases a conversation identity before
	// a committed decision is recorded. decisionsClosed is guarded by mu.
	activeDecisions sync.WaitGroup
	decisionsClosed bool
	// The read loop receives this file length just before Pi's settlement.
	settledFileSize int64
	// readDone closes when everything the subprocess printed has been handled.
	readDone chan struct{}
	// processExited closes after Wait returns and its admission slot is released.
	processExited chan struct{}
	// grant is the session's API credential and the single source of truth
	// for which artifact it may touch. In create mode it starts unbound and
	// the API's create handler binds it — the session never derives its
	// artifact from tool output, which the model's arguments shape.
	grant *agentscope.Grant
	// hideModelIdentity is the manager's platform-mode setting, copied at
	// construction so the two seams that publish Pi's protocol read it off
	// the session itself rather than reaching back through the manager
	// (av-siqf, redact.go).
	hideModelIdentity bool

	mgr     *Manager
	process agentrun.Process
	stdin   io.WriteCloser

	writeMu sync.Mutex // serializes stdin writes; never held by kill/Close
	abortMu sync.Mutex // serializes Stop requests, not decision work or delivery
	// promptMu keeps one prompt in flight at a time, from send to response.
	// Pi runs a prompt's input hook (the guardrail screen) before answering
	// it, and the guard's signal names no prompt, so serializing is what ties
	// guardBlocked to the one prompt that set it (av-gust). A second send
	// waits at most one screen.
	promptMu sync.Mutex

	mu    sync.Mutex // guards everything below
	title string     // the conversation's first prompt, shortened
	// resumeNotice is the sentence the first prompt of a resumed conversation
	// carries (prompt.go); it is held until a prompt has actually landed.
	resumeNotice        string
	subs                map[*eventSubscriber]struct{}
	backlog             []StreamEvent
	eventSequence       uint64
	backlogBytes        int
	settledTranscript   TranscriptSnapshot
	pending             map[string]chan rpcResponse
	diagnostics         *diagnosticsRequest
	agentActionsSource  string
	hasAgentActions     bool
	permissionPages     permissionPages
	interactions        map[string]Interaction
	committedThemes     []committedTheme // chosen looks, persisted beside the transcript
	decisionGate        chan struct{}    // admission/commit gate; acquired with context
	aborting            bool
	interactionsStopped bool   // remains fenced after Stop until an explicit prompt
	interactionEpoch    uint64 // fences prompts prepared before a concurrent Stop
	streaming           bool
	settled             bool // the latest run has finished
	closed              bool
	stopping            bool // unavailable to callers, but still draining its final writes
	lastActive          time.Time
	prepared            bool
	promptInFlight      bool
	preparationExpired  bool
	preparationTimer    *time.Timer
	// guardBlocked records that the guard extension handled the prompt in
	// flight instead of running it (av-gust): the model never saw it. Pi emits
	// that signal before the prompt's response, so Prompt can read it once the
	// response arrives; promptMu guarantees there is only one prompt it can
	// belong to.
	guardBlocked bool

	// Usage accounting (av-2yws). usageCur is the cumulative usage of the
	// assistant response in flight (Pi reports it per response, streaming);
	// usageRecorded is the sum of durable ledger rows for this session's own
	// model/tool/compaction spend — guardrail rows excluded, since Pi's
	// totals never count them.
	usageCur       Usage
	usageCurActive bool
	usageRecorded  store.UsageTotals
	// reconcileMu keeps one settle reconciliation running at a time, so each
	// one's stats snapshot is taken after the previous one's gap row landed.
	reconcileMu sync.Mutex

	// Spend cap state (av-99f4). turnTimer is the per-turn wall-clock
	// ceiling, the one hard stop besides the instance ceiling.
	turnTimer *time.Timer

	done chan struct{}
}

// rpcResponse is one correlated Pi response plus the session's recorded usage
// at the moment the read loop reached it. Pi writes its stdout in order, so
// every usage event it emitted before answering has been recorded by then, and
// none it emitted after has: that snapshot is the baseline a get_session_stats
// answer can be compared against (av-2yws).
type rpcResponse struct {
	line     json.RawMessage
	recorded store.UsageTotals
}

// ArtifactID is the artifact this session is scoped to, or "" while a
// create-mode session has yet to save anything.
func (s *Session) ArtifactID() string { return s.grant.Scope().ArtifactID }

// ErrSessionEnded refuses a change to a conversation whose process has ended:
// what continues it is a new session, which reads the kept record afresh.
var ErrSessionEnded = errors.New("this conversation has ended")

// ErrNoPrivacyChoice is returned when a session that is not a Modify
// conversation — a background job, or one started from the native app — is
// asked to make its own privacy choice. Those follow the artifact's setting.
var ErrNoPrivacyChoice = errors.New("only a Modify conversation makes its own privacy choice")

// ErrPrivacyChanged is returned by [Session.PromptHeldTo] when the
// conversation is not held to the privacy the prompt was sent under, so the
// prompt was not sent.
var ErrPrivacyChanged = errors.New("the conversation's privacy changed before the prompt was sent")

// ErrPrivacyUnknown is returned by [Session.PromptHeldTo] when the privacy
// the conversation is held to could not be read, so the prompt was not sent.
var ErrPrivacyUnknown = errors.New("couldn't read the conversation's privacy")

// acquirePersist admits bounded stores and snapshots without letting a
// cancelled caller wait behind another writer forever.
func (s *Session) acquirePersist(ctx context.Context) (func(), error) {
	s.mu.Lock()
	if s.persistGate == nil {
		s.persistGate = make(chan struct{}, 1)
	}
	gate := s.persistGate
	s.mu.Unlock()
	select {
	case gate <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-gate
			return nil, err
		}
		return func() { <-gate }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// SetStatePrivate records the owner's choice, in this conversation, about
// whether the agent may use the artifact's saved data (Exh-uf6a), and returns
// the choice's revision. It takes effect on the agent's next request,
// including in a turn already running, and every page watching the
// conversation is told.
//
// The kept record is written first, so a choice that could not be kept is not
// made either. The persistence gate orders it with persistTranscript, which saves
// the choice the grant holds, and with the end of the session: removeScratch
// waits for it before a resume can read the record, and a change that comes
// after the end is refused. Making a choice is using the conversation, so a
// session prepared ahead of its first prompt is kept like one that has had it.
func (s *Session) SetStatePrivate(ctx context.Context, private bool) (uint64, error) {
	if scope := s.grant.Scope(); scope.Document != "" || scope.DeviceID != "" {
		return 0, ErrNoPrivacyChoice
	}
	releasePersist, err := s.acquirePersist(ctx)
	if err != nil {
		return 0, err
	}
	defer releasePersist()
	s.mu.Lock()
	ended := s.closed
	s.mu.Unlock()
	if ended {
		return 0, ErrSessionEnded
	}
	if artifactID := s.ArtifactID(); artifactID != "" {
		if err := s.mgr.st.SetTranscriptStatePrivate(ctx, s.OwnerID, artifactID, s.ID, private); err != nil {
			return 0, fmt.Errorf("keep the conversation's privacy choice: %w", err)
		}
	}
	// writeMu orders the change with a prompt being written to the agent: a
	// prompt checked against the old choice is written before the new one
	// applies (PromptHeldTo).
	s.writeMu.Lock()
	s.mu.Lock()
	s.grant.SetStatePrivate(private)
	s.finishDiagnosticsLocked(nil)
	s.claimPreparationLocked()
	s.privacyRevision++
	revision := s.privacyRevision
	s.mu.Unlock()
	s.writeMu.Unlock()
	s.broadcastPrivacy(private, revision)
	return revision, nil
}

// artifactStatePrivateChanged tells a conversation that has made no choice of
// its own that the artifact's default it follows has changed, so every page
// watching it shows what it is now held to. One that has made a choice is
// unaffected. The default is read after the revision is taken, so when two
// changes race, the higher revision carries the one saved last.
func (s *Session) artifactStatePrivateChanged(artifactDefault func() (bool, error)) {
	s.mu.Lock()
	if s.closed || s.grant.StateChoice() != nil {
		s.mu.Unlock()
		return
	}
	s.finishDiagnosticsLocked(nil)
	s.privacyRevision++
	revision := s.privacyRevision
	s.mu.Unlock()
	private, err := artifactDefault()
	if err != nil {
		slog.Warn("read the artifact's saved-data default", slog.String("session_id", s.ID), slog.String("err", err.Error()))
		return
	}
	s.broadcastPrivacy(private, revision)
}

// PrivacyEvent is the stream line that tells a page what the conversation is
// held to; a page shows the one with the highest revision.
func PrivacyEvent(private bool, revision uint64) []byte {
	event, _ := json.Marshal(map[string]any{"type": "jigsmith_privacy", "private_state": private, "privacy_revision": revision})
	return event
}

func (s *Session) broadcastPrivacy(private bool, revision uint64) {
	s.broadcast(PrivacyEvent(private, revision))
}

// StatePrivate reports whether the agent is kept from the artifact's saved
// data now — the conversation's choice, or artifactDefault when it has none —
// and the revision of the choice that answer reflects. A page shows a report
// only if it is no older than the one it shows, since replies and stream
// events can arrive in either order.
//
// As in [agentscope.Grant.StatePrivate], a choice made while the default was
// read wins. The revision is taken before the default, so the value reported
// is never older than its revision.
func (s *Session) StatePrivate(artifactDefault func() (bool, error)) (bool, uint64, error) {
	choice, revision := s.privacyChoice()
	if choice != nil {
		return *choice, revision, nil
	}
	private, err := artifactDefault()
	if choice, chosenAt := s.privacyChoice(); choice != nil {
		return *choice, chosenAt, nil
	}
	return private, revision, err
}

func (s *Session) privacyChoice() (*bool, uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.grant.StateChoice(), s.privacyRevision
}

// Done is closed when the subprocess exits.
func (s *Session) Done() <-chan struct{} { return s.done }

// TranscriptSnapshot is a read-only transcript prefix. Replay starts after
// Since in this session's stream.
type TranscriptSnapshot struct {
	Messages []TranscriptMessage
	Since    uint64
}

// AttachmentState separates the transcript's replay cursor from the sequence
// through which Running is authoritative. The retained replay can include
// settles older than the turn that was running when the ticket was minted.
type AttachmentState struct {
	Transcript TranscriptSnapshot
	Sequence   uint64
	Running    bool
	// Prepared reports that the original preparation lease is still unclaimed.
	Prepared bool
}

func (s *Session) AttachmentState() AttachmentState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return AttachmentState{
		Transcript: s.attachmentSnapshotLocked(),
		Sequence:   s.eventSequence,
		Running:    s.streaming,
		Prepared:   s.prepared && !s.promptInFlight && !s.stopping && !s.closed,
	}
}

// attachmentSnapshotLocked prefers the starting transcript plus full replay,
// which includes live-only notes. Once replay is trimmed, use the latest
// durable transcript and skip its events even if some of them are still
// retained.
func (s *Session) attachmentSnapshotLocked() TranscriptSnapshot {
	if s.oldestEventLocked() > 1 && s.settledTranscript.Since != 0 {
		return s.settledTranscript
	}
	return TranscriptSnapshot{Messages: s.transcriptBaseline}
}

func (s *Session) oldestEventLocked() uint64 {
	if len(s.backlog) != 0 {
		return s.backlog[0].Sequence
	}
	return s.eventSequence + 1
}

// Subscribe replays retained events, then streams live events. oldest is the
// first sequence available when the subscription starts (or the next sequence
// if nothing has been published). Excess clients receive a closed channel and
// oldest=0. Unsubscribe releases its queue and worker.
func (s *Session) Subscribe() (events <-chan StreamEvent, unsubscribe func(), oldest uint64) {
	events, unsubscribe, oldest, _ = s.SubscribeFrom(0, false)
	return
}

// SubscribeFrom is Subscribe for a page that resumes from cursor since.
//
// attached marks a page that installed the prefix its ticket carried and has
// not yet been shown an event on this stream, so those rows describe the
// session as it was when the ticket was minted. That prefix can be stale: a
// turn may settle, and retention move past since, before this subscription
// runs. prefix is then the transcript the server can vouch for now, and the
// caller resumes after prefix.Since instead of since.
//
// prefix is zero when the replay still covers every event from since — the
// page's own prefix plus that replay is then complete, and replaying is what
// keeps live-only rows, such as artifact notes, that a durable transcript does
// not carry. It is never behind since, so a page can only move its cursor
// forward. When it is set, it is still only what the session could cover:
// retention may have run past prefix.Since too, which the caller reports as a
// gap after the prefix.
//
// The prefix, its cursor, the retained events and oldest are read under one
// lock, so they describe the same moment of the session — the boundary between
// what the page is handed as a transcript and what it is replayed.
func (s *Session) SubscribeFrom(since uint64, attached bool) (events <-chan StreamEvent, unsubscribe func(), oldest uint64, prefix TranscriptSnapshot) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sub := newEventSubscriber()
	if len(s.subs) >= maxSubscribers {
		close(sub.events)
		return sub.events, func() {}, 0, TranscriptSnapshot{}
	}
	oldest = s.oldestEventLocked()
	if attached && since < oldest-1 {
		// Replay cannot bridge from the page's cursor. Only a settlement that
		// landed after the ticket was minted can cover what it lost; without
		// one the page keeps its prefix and the stream reports the gap.
		if authoritative := s.attachmentSnapshotLocked(); authoritative.Since > since {
			prefix = authoritative
		}
	}
	for _, ev := range s.backlog {
		sub.enqueue(ev)
	}
	s.subs[sub] = struct{}{}
	go sub.run(s.done)
	return sub.events, func() {
		s.mu.Lock()
		sub.stop()
		// Release retained bytes before making capacity available to a new tab.
		<-sub.finished
		delete(s.subs, sub)
		s.mu.Unlock()
	}, oldest, prefix
}

// selectionFile is the session file that carries the elements the user selected
// to the subprocess. The extension's get_selection tool is told its path
// through JIGSMITH_SELECTION_FILE.
const selectionFile = "selection.json"

// Prompt sends a user prompt, optionally with images and the elements the user
// selected in the artifact preview. If the agent is mid-stream the message is
// queued as a steering message.
//
// message is the user's own words and travels as-is. A selection is untrusted —
// an element's markup is the artifact's own, which a URL ingest took verbatim
// from a remote page — so none of it goes into the prompt: it is handed to the
// subprocess through a file, the prompt says only that elements were selected
// (a fixed sentence), and the model reads them with get_selection, which
// returns them as a tool result.
//
// timeZone is the IANA zone the person's browser reported with this prompt, or
// "" when it sent none; get_current_time reads it (Exh-yv8y).
func (s *Session) Prompt(ctx context.Context, message string, images []ImageContent, selection []string, timeZone string) error {
	return s.prompt(ctx, message, images, selection, timeZone, false, nil)
}

var ErrPromptWhileRunning = errors.New("a change is already running in this conversation")

// PromptIdle is used by Modify, whose queue starts new turns and never steers.
func (s *Session) PromptIdle(ctx context.Context, message string, images []ImageContent, selection []string, timeZone string) error {
	return s.prompt(ctx, message, images, selection, timeZone, true, nil)
}

// PromptHeldTo sends a prompt only if the conversation is held to
// expectPrivate — its own choice, or artifactDefault when it has none — at the
// moment the prompt is written to the agent (Exh-uf6a). Otherwise it sends
// nothing and returns ErrPrivacyChanged, so a change the person did not see
// when sending — a press that failed, another tab's, a new default — never
// starts a turn under access they did not expect. A conversation's own choice
// cannot change between the check and the write (SetStatePrivate waits for
// the write); the artifact's setting is read just before the prompt's
// selection and time zone are written, and a change after that is a newer
// choice, which applies to the turn's next request. idleOnly is
// [Session.PromptIdle]'s rule.
func (s *Session) PromptHeldTo(ctx context.Context, expectPrivate bool, artifactDefault func() (bool, error), idleOnly bool, message string, images []ImageContent, selection []string, timeZone string) error {
	return s.prompt(ctx, message, images, selection, timeZone, idleOnly, func() error {
		private, _, err := s.StatePrivate(artifactDefault)
		if err != nil {
			return fmt.Errorf("%w: %w", ErrPrivacyUnknown, err)
		}
		if private != expectPrivate {
			return ErrPrivacyChanged
		}
		return nil
	})
}

// prompt sends one prompt. heldTo, when set, is checked as the prompt is
// written to the agent, and a prompt it refuses is neither sent nor
// published: a running turn goes on reading its own selection and labelling
// its saves with its own prompt.
func (s *Session) prompt(ctx context.Context, message string, images []ImageContent, selection []string, timeZone string, idleOnly bool, heldTo func() error) error {
	s.promptMu.Lock()
	defer s.promptMu.Unlock()
	if s.grant != nil && s.grant.Scope().Document != "" {
		expected := GenerateWidgetPrompt
		switch s.grant.Scope().Document {
		case agentscope.Home:
			expected = GenerateHomePrompt
		case agentscope.ThemeSource:
			expected = UpdateThemesPrompt
		}
		if message != expected || len(images) != 0 || len(selection) != 0 || s.grant.Prompt() != "" {
			return errors.New("this one-shot session only accepts its server-generated prompt")
		}
	}
	s.mu.Lock()
	if idleOnly && s.streaming {
		s.mu.Unlock()
		return ErrPromptWhileRunning
	}
	waiting := s.hasPendingInteractions()
	if s.aborting {
		s.mu.Unlock()
		return ErrInteractionStopping
	}
	connectorPending, permissionPending, themePending := false, false, false
	for _, interaction := range s.interactions {
		if !interaction.Pending() {
			continue
		}
		switch interaction.Kind {
		case InteractionAPIConnector:
			connectorPending = true
		case InteractionPermission:
			permissionPending = true
		case InteractionTheme:
			themePending = true
		}
	}
	epoch := s.interactionEpoch
	s.mu.Unlock()
	if waiting {
		if connectorPending {
			return fmt.Errorf("%w: review the private connection card to continue, or stop this request; never send a key in chat", ErrConnectorPending)
		}
		if permissionPending {
			return ErrPermissionPending
		}
		if themePending {
			return ErrThemePending
		}
		return ErrQuestionPending
	}

	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		return fmt.Errorf("agent session closed")
	}
	s.promptInFlight = true
	s.mu.Unlock()
	defer s.finishPromptAdmission()

	// The between-turns gate (av-99f4), inside promptMu so two concurrent
	// prompts cannot both pass it. It runs before the send because a session
	// over budget must not pay for the guardrail screen either.
	if err := s.capBeforePrompt(); err != nil {
		return err
	}
	s.mu.Lock()
	steer := s.streaming
	s.lastActive = time.Now()
	s.guardBlocked = false
	s.mu.Unlock()
	// The artifact versions the agent writes while answering this are labelled
	// with it (api.versionProvenance reads it off the grant). Published as the
	// prompt is written, once heldTo has let it through.
	publish := func() error {
		s.grant.SetPrompt(withoutHostNotices(message))
		if err := s.writeSelection(selection); err != nil {
			return err
		}
		return s.writeTimeZone(timeZone)
	}
	text := message
	if len(selection) > 0 {
		text += "\n\n" + selectionNotice(len(selection))
	}
	s.mu.Lock()
	notice := s.resumeNotice
	s.mu.Unlock()
	if notice != "" {
		text += "\n\n" + notice
	}

	cmd := map[string]any{"type": "prompt", "message": text}
	if len(images) > 0 {
		cmd["images"] = images
	}
	// Pi also refuses a busy prompt without streamingBehavior. Leave it
	// unset for Modify even if Go has not read the sidecar's start yet.
	if steer && !idleOnly {
		cmd["streamingBehavior"] = "steer"
	}

	response, err := s.callWithAdmission(ctx, cmd, func() error {
		if heldTo != nil {
			if err := heldTo(); err != nil {
				return err
			}
		}
		if err := publish(); err != nil {
			return err
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.closed || s.stopping || s.aborting || s.interactionEpoch != epoch {
			return ErrInteractionStopping
		}
		if idleOnly && s.streaming {
			return ErrPromptWhileRunning
		}
		s.interactionsStopped = false
		return nil
	})
	resp := response.line
	if err != nil {
		return err
	}
	var r struct {
		Success bool   `json:"success"`
		Error   string `json:"error"`
	}
	if err := json.Unmarshal(resp, &r); err != nil {
		return err
	}
	if !r.Success {
		return fmt.Errorf("prompt rejected: %s", r.Error)
	}
	s.promptLanded(message)
	return nil
}

// promptLanded records what a prompt reaching the agent settles: the
// conversation takes its name from the first one, and a resumed conversation
// has now been told it was resumed. A prompt the guardrail refused never
// reached the agent, so it settles neither — its words are not in the stored
// conversation, and the sentence it carried was never read.
func (s *Session) promptLanded(message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.guardBlocked {
		return
	}
	s.claimPreparationLocked()
	if s.title == "" {
		// The person's words name the conversation. The notes the session and the
		// host page append for the model are not what they said, so they are
		// stripped here as they are from a transcript (Exh-xj41).
		s.title = ConversationTitle(withoutHostNotices(message))
	}
	s.resumeNotice = ""
}

// The caller holds s.mu. agent_start also claims the session: its accepted
// input must survive even if the HTTP caller disconnects before RPC replies.
func (s *Session) claimPreparationLocked() {
	s.prepared = false
	if s.preparationTimer != nil {
		s.preparationTimer.Stop()
		s.preparationTimer = nil
	}
}

// timeZoneFile is the session file holding the IANA
// time zone the person's browser last reported. get_current_time reads it
// (JIGSMITH_TIME_ZONE_FILE); the instant comes from the subprocess's own clock.
const timeZoneFile = "timezone"

// ianaTimeZone admits the shape of an IANA zone name and nothing else, so the
// value that reaches the model through get_current_time cannot carry text.
var ianaTimeZone = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+\-]{0,31}(/[A-Za-z0-9_+\-]{1,32}){0,2}$`)

// ValidTimeZone reports whether zone is empty or shaped like an IANA name.
// Whether the name exists is the tool's question: it falls back to UTC, and
// says so, for one its runtime does not know.
func ValidTimeZone(zone string) bool {
	return zone == "" || ianaTimeZone.MatchString(zone)
}

// writeTimeZone records the zone a prompt reported. A prompt without one
// leaves the last zone in place: an older tab or an API caller sends none, and
// the person has not moved because of it.
func (s *Session) writeTimeZone(zone string) error {
	if zone == "" {
		return nil
	}
	if !ValidTimeZone(zone) {
		return fmt.Errorf("invalid time zone")
	}
	return s.process.WriteFile(timeZoneFile, []byte(zone))
}

// writeSelection makes selection.json say exactly what the user selected with
// this prompt: the file is replaced, or removed when nothing was selected, so
// get_selection can never return the previous prompt's elements for a prompt
// that selected none.
func (s *Session) writeSelection(selection []string) error {
	if len(selection) == 0 {
		return s.process.RemoveFile(selectionFile)
	}
	b, err := json.Marshal(selection)
	if err != nil {
		return err
	}
	return s.process.WriteFile(selectionFile, b)
}

// Abort asks pi to stop the current run.
func (s *Session) Abort(ctx context.Context) error {
	// A blocked pipe or unresponsive Pi must not strand Stop. kill does not
	// acquire the decision gate or writer lock, so the deadline can interrupt it.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	stopKill := context.AfterFunc(ctx, s.kill)
	defer stopKill()
	s.abortMu.Lock()
	defer s.abortMu.Unlock()
	release, err := s.acquireDecision(ctx)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.aborting = true
	s.finishDiagnosticsLocked(nil)
	s.interactionsStopped = true
	s.interactionEpoch++
	s.mu.Unlock()
	// Retire actions before sending Stop, never after its acknowledgement.
	s.expireInteractions("")
	release()
	defer func() { s.mu.Lock(); s.aborting = false; s.mu.Unlock() }()
	_, err = s.roundTrip(ctx, map[string]any{"type": "abort"})
	return err
}

// roundTrip sends one RPC command and waits for its correlated response.
func (s *Session) roundTrip(ctx context.Context, cmd map[string]any) (json.RawMessage, error) {
	resp, err := s.call(ctx, cmd)
	return resp.line, err
}

// call is roundTrip keeping the recorded-usage snapshot beside the response.
func (s *Session) call(ctx context.Context, cmd map[string]any) (rpcResponse, error) {
	return s.callWithAdmission(ctx, cmd, nil)
}

// The optional admission check runs under the writer lock, immediately before
// a prompt reaches Pi. A prompt prepared before Stop cannot reopen its epoch.
func (s *Session) callWithAdmission(ctx context.Context, cmd map[string]any, admit func() error) (rpcResponse, error) {
	id := uuid.New().String()
	cmd["id"] = id
	ch := make(chan rpcResponse, 1)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return rpcResponse{}, fmt.Errorf("session closed")
	}
	s.pending[id] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
	}()

	line, err := json.Marshal(cmd)
	if err != nil {
		return rpcResponse{}, err
	}
	err = s.writePi(ctx, append(line, '\n'), admit)
	if err != nil {
		return rpcResponse{}, fmt.Errorf("write to pi: %w", err)
	}

	timeout := time.NewTimer(2 * time.Minute)
	defer timeout.Stop()
	select {
	case resp := <-ch:
		return resp, nil
	case <-s.done:
		return rpcResponse{}, fmt.Errorf("agent process exited")
	case <-timeout.C:
		return rpcResponse{}, fmt.Errorf("timed out waiting for pi response")
	case <-ctx.Done():
		return rpcResponse{}, ctx.Err()
	}
}

// readLoop consumes pi's stdout: correlates responses, tracks streaming
// state, detects artifact saves, and broadcasts every event to subscribers.
//
// A finished turn is announced only once its conversation has been read, which
// can take a while from another machine. Meanwhile replies are still delivered,
// so Stop works, and events are held to keep their order.
func (s *Session) readLoop(stdout io.Reader) {
	defer close(s.readDone)
	lines := make(chan []byte)
	go func() {
		defer close(lines)
		readEventLines(stdout, s.ID, lines)
	}()

	var held [][]byte
	heldBytes := 0
	var turn *settledTurn // finished, and waiting for its conversation
	for lines != nil || turn != nil {
		incoming := lines
		var read <-chan struct{}
		if turn != nil {
			read = turn.read
			if heldBytes > maxEventQueueBytes {
				incoming = nil // let Pi wait instead of holding more
			}
		}
		select {
		case line, open := <-incoming:
			switch {
			case !open:
				lines = nil
			case turn == nil:
				turn = s.observe(line)
			case passesTurn(line):
				s.observe(line)
			default:
				held = append(held, line)
				heldBytes += len(line)
			}
		case <-read:
			s.announce(turn)
			turn = nil
			for len(held) > 0 && turn == nil {
				heldBytes -= len(held[0])
				turn = s.observe(held[0])
				held = held[1:]
			}
		}
	}
}

// readEventLines sends each line of Pi's output, and owns none afterwards.
func readEventLines(stdout io.Reader, sessionID string, lines chan<- []byte) {
	reader := bufio.NewReaderSize(stdout, 64<<10)
	for {
		line, oversized, err := readEventLine(reader)
		if oversized {
			slog.Warn("discarded oversized pi event", slog.String("session_id", sessionID), slog.Int("limit_bytes", maxEventLineBytes))
		} else if len(line) > 0 {
			lines <- bytes.TrimRight(line, "\r\n")
		}
		if err != nil {
			return
		}
	}
}

// passesTurn reports whether a line can be handled ahead of the events held
// behind a finished turn. Replies can, except Pi's usage totals: those count
// the usage events printed before them, which must have been recorded first.
func passesTurn(line []byte) bool {
	var probe struct {
		Type    string `json:"type"`
		Command string `json:"command"`
	}
	return json.Unmarshal(line, &probe) == nil && probe.Type == "response" && probe.Command != statsCommand
}

// settledTurn is a finished turn whose conversation is being read back.
type settledTurn struct {
	line       []byte
	artifactID string
	size       int64
	read       chan struct{} // closed once file and err are set
	file       string
	err        error
}

// historyLimit bounds one read of the conversation. A lost connection is
// noticed sooner; this is for a worker that is there and does not answer.
const historyLimit = 2 * time.Minute

func (s *Session) settle(line []byte, artifactID string, size int64) *settledTurn {
	turn := &settledTurn{line: line, artifactID: artifactID, size: size, read: make(chan struct{})}
	go func() {
		defer close(turn.read)
		ctx, cancel := context.WithTimeout(context.Background(), historyLimit)
		defer cancel()
		turn.file, turn.err = s.process.History(ctx, size)
	}()
	return turn
}

// announce tells subscribers the turn is finished, and stores it. A turn that
// went down with its machine is not announced: the session's closing says so.
func (s *Session) announce(turn *settledTurn) {
	if turn.err != nil {
		slog.Warn("transcript read failed", slog.String("session_id", s.ID), slog.String("err", turn.err.Error()))
	}
	if errors.Is(turn.err, agentrun.ErrLost) || errors.Is(turn.err, context.DeadlineExceeded) {
		s.kill()
		return
	}
	sequence := s.broadcast(s.redact(turn.line))
	if turn.file == "" {
		return // unreadable, or Pi has written nothing yet
	}
	s.persisting.Add(1)
	go func() {
		defer s.persisting.Done()
		s.persistTranscript(turn.artifactID, sequence, turn.size, turn.file)
	}()
}

// handleLine observes one line and waits for the turn it may have finished.
func (s *Session) handleLine(line []byte) {
	if turn := s.observe(line); turn != nil {
		<-turn.read
		s.announce(turn)
	}
}

// observe acts on one line of Pi's output. It returns the turn the line
// finished when that still has to be announced.
func (s *Session) observe(line []byte) *settledTurn {
	var probe struct {
		Type       string `json:"type"`
		ID         string `json:"id"`
		ToolName   string `json:"toolName"`
		ToolCallID string `json:"toolCallId"`
		IsError    bool   `json:"isError"`
		// Usage, Message and Result are raw, and that is load-bearing. This
		// one probe parses every line Pi emits, and shapes collide across
		// event types: "message" is a *string* on an extension_ui_request
		// notification and an *object* on message_end, and a tool's result
		// can carry anything at all. A typed field here made json.Unmarshal
		// fail on the whole line, which silently dropped guard signals
		// before guardSignalOf ever saw them. Whatever is not understood
		// must cost the extraction, never the line.
		Usage   json.RawMessage `json:"usage"`
		Message json.RawMessage `json:"message"`
		Result  json.RawMessage `json:"result"`
	}
	if err := json.Unmarshal(line, &probe); err != nil {
		slog.Debug("unparseable pi output", slog.String("session_id", s.ID), slog.String("line", truncate(string(line), 200)))
		return nil
	}

	if probe.Type == "extension_ui_request" {
		var message string
		if json.Unmarshal(probe.Message, &message) == nil {
			if size, ok := strings.CutPrefix(message, "jigsmith_transcript_size:"); ok {
				s.settledFileSize = 0
				if n, err := strconv.ParseInt(size, 10, 64); err == nil && n > 0 {
					s.settledFileSize = n
				}
				return nil
			}
			if message == "jigsmith_source:prepared" {
				s.broadcast([]byte(`{"type":"jigsmith_source_prepared"}`))
				return nil
			}
		}
	}
	if verb, detail, ok := guardSignalOf(line); ok {
		s.handleGuardSignal(verb, detail)
		return nil
	}
	if probe.Type == "extension_ui_request" && (s.receiveQuestions(line) || s.receiveAPIConnector(line) || s.receivePermission(line) || s.receiveTheme(line)) {
		return nil
	}

	if probe.Type == "response" && probe.ID != "" {
		s.mu.Lock()
		ch := s.pending[probe.ID]
		recorded := s.usageRecorded
		s.mu.Unlock()
		if ch != nil {
			// copy: line's backing array is reused by the reader
			ch <- rpcResponse{line: json.RawMessage(bytes.Clone(line)), recorded: recorded}
		}
		return nil
	}

	switch probe.Type {
	case "agent_start":
		s.mu.Lock()
		s.claimPreparationLocked()
		s.streaming = true
		s.settled = false
		s.lastActive = time.Now()
		s.mu.Unlock()
	case "message_update":
		if u, ok := decodeUsage(probe.Usage); ok {
			s.noteStreamingUsage(u)
		}
	case "message_end":
		// The authoritative final message: role decides the row's source,
		// provider/model name the spend, usage is the meter.
		var msg struct {
			Role         string          `json:"role"`
			Provider     string          `json:"provider"`
			Model        string          `json:"model"`
			StopReason   string          `json:"stopReason"`
			ErrorMessage string          `json:"errorMessage"`
			Usage        json.RawMessage `json:"usage"`
		}
		if json.Unmarshal(probe.Message, &msg) == nil {
			if msg.Role == "assistant" && msg.StopReason == "error" {
				// Keep provider diagnostics server-side before hosted events are
				// redacted. Log only the error, never the conversation payload.
				slog.Error("agent provider request failed", slog.String("session_id", s.ID),
					slog.String("provider", msg.Provider), slog.String("model", msg.Model),
					slog.String("err", msg.ErrorMessage))
			}
			if u, ok := decodeUsage(msg.Usage); ok {
				s.noteMessageUsage(msg.Role, msg.Provider, msg.Model, u)
			}
		}
	case "compaction_end":
		var res struct {
			Usage json.RawMessage `json:"usage"`
		}
		if json.Unmarshal(probe.Result, &res) == nil {
			if u, ok := decodeUsage(res.Usage); ok {
				s.noteCompactionUsage(u)
			}
		}
	case "turn_start":
		s.armTurnClock()
	case "turn_end":
		s.clearTurnClock()
	case "agent_settled":
		s.expireInteractions("")
		s.mu.Lock()
		s.finishDiagnosticsLocked(nil)
		s.streaming = false
		s.historyPrompt = nil
		s.historyReplies = nil
		s.settled = true
		s.lastActive = time.Now()
		s.mu.Unlock()
		s.clearTurnClock()
		// The settle is where the ledger is squared with Pi's own totals —
		// usage sources that emit no event (tool-reported usage, cache
		// warming) are recorded here as the difference (av-2yws). The
		// response in flight is flushed here, on the read loop, so the flush
		// can only ever see this turn's response and never a later one's.
		s.flushInFlightUsage()
		go s.reconcileUsage()
	case "tool_execution_end":
		if probe.ToolCallID != "" {
			s.expireInteractions(probe.ToolCallID)
		}
		var res struct {
			Details map[string]any `json:"details"`
		}
		if !probe.IsError && json.Unmarshal(probe.Result, &res) == nil {
			switch res.Details["jigsmith"] {
			case "questions_answered":
				if res.Details["blocked"] == true {
					requestID, _ := res.Details["requestId"].(string)
					s.blockQuestionReply(requestID, probe.ToolCallID)
				} else if id, ok := res.Details["requestId"].(string); ok {
					s.mu.Lock()
					if s.interactions[id].ToolCallID == probe.ToolCallID {
						s.historyReplies = append(s.historyReplies, id)
					}
					s.mu.Unlock()
				}
			case "artifact_saved":
				s.noteArtifactSaved(res.Details)
			case "state_changed":
				s.noteStateChanged(res.Details)
			case "widget_saved":
				s.noteWidgetSaved(res.Details)
			case "home_widget_saved":
				if id := s.ArtifactID(); id != "" && res.Details["artifactId"] == id {
					event, _ := json.Marshal(map[string]any{"type": "jigsmith_home_widget_saved", "artifactId": id})
					s.broadcast(event)
				}
			case "connection_requested":
				s.noteConnectionRequested(res.Details)
			}
		}
	}

	if probe.Type == "agent_settled" {
		size := s.settledFileSize
		s.settledFileSize = 0
		if artifactID := s.ArtifactID(); artifactID != "" {
			return s.settle(line, artifactID, size)
		}
	}
	s.broadcast(s.redact(line))
	return nil
}

// redact applies the platform-mode filter to one event line on its way out of
// this process. It is the one place the manager's HideModelIdentity setting is
// consulted.
func (s *Session) redact(doc []byte) []byte {
	if !s.hideModelIdentity {
		return doc
	}
	return redactModelIdentity(doc)
}

// noteArtifactSaved emits the synthetic event the chat UI uses to re-render
// the live preview, after a create/update tool call lands.
//
// The id comes from the session's grant, which the API's create handler bound
// from the row it wrote — not from the tool result, whose contents are shaped
// by model-supplied arguments. A session therefore cannot be talked into
// pointing its own preview, transcript, or scope at somebody else's artifact
// (av-e0yj). The same is true of the two note* functions below: all three read
// s.ArtifactID(), so the session has exactly one notion of what it is working
// on and nothing the model emits can move it.
func (s *Session) noteArtifactSaved(details map[string]any) {
	artifactID := s.ArtifactID()
	if artifactID == "" {
		slog.Warn("agent reported a save with no artifact bound to the session",
			slog.String("session_id", s.ID))
		return
	}
	ev, _ := json.Marshal(map[string]any{
		"type":       "jigsmith_artifact_saved",
		"artifactId": artifactID,
		"action":     details["action"],
		"title":      details["title"],
		"renderUrl":  details["renderUrl"],
		"footprint":  details["footprint"],
		"warnings":   details["warnings"],
	})
	s.broadcast(ev)
}

// noteStateChanged asks the live preview to refresh after a committed
// action or legacy state edit. A refusal never carries this event.
func (s *Session) noteStateChanged(details map[string]any) {
	artifactID := s.ArtifactID()
	if artifactID == "" {
		return
	}
	ev, _ := json.Marshal(map[string]any{
		"type":       "jigsmith_state_changed",
		"artifactId": artifactID,
		"action":     details["action"],
		"key":        details["key"],
	})
	s.broadcast(ev)
}

// noteWidgetSaved is the set_widget counterpart (av-fafu). It stays a distinct
// event rather than reusing jigsmith_artifact_saved because the two mean
// different things to the chat UI — the artifact's live preview did not change,
// only the tile beside it — and because a widget save carries its own warning:
// origins the artifact's allowlist does not cover, which the browser will block.
func (s *Session) noteWidgetSaved(details map[string]any) {
	artifactID := s.ArtifactID()
	if artifactID == "" {
		return
	}
	ev, _ := json.Marshal(map[string]any{
		"type":       "jigsmith_widget_saved",
		"artifactId": artifactID,
		"widgetUrl":  details["widgetUrl"],
		"unapproved": details["unapproved"],
	})
	s.broadcast(ev)
}

func (s *Session) noteConnectionRequested(details map[string]any) {
	artifactID := s.ArtifactID()
	if artifactID == "" {
		return
	}
	ev, _ := json.Marshal(map[string]any{
		"type": "jigsmith_connection_requested", "artifactId": artifactID,
		"provider": details["provider"], "requestId": details["requestId"],
	})
	s.broadcast(ev)
}

// persistTranscript stores the conversation with the artifact, tied to the
// version the artifact is at (av-y7td). Runs after each settled turn, so what is
// kept tracks the conversation as it grows, and is exactly what Pi would start
// from if the conversation were resumed: its own session file, read back.
func (s *Session) persistTranscript(artifactID string, sequence uint64, size int64, file string) {
	releasePersist, _ := s.acquirePersist(context.Background())
	defer releasePersist()
	if sequence != 0 && sequence <= s.persistedSequence {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	s.mu.Lock()
	title := s.title
	committedThemes := append([]committedTheme(nil), s.committedThemes...)
	s.mu.Unlock()
	var statePrivate *bool
	if s.grant != nil {
		statePrivate = s.grant.StateChoice()
	}
	// Older sidecars can still save their file, but only a Pi-provided
	// boundary can be paired with an SSE cursor.
	var snapshot TranscriptSnapshot
	if sequence > 0 && size > 0 {
		snapshot = TranscriptSnapshot{Messages: projectSessionFile(file, committedThemes), Since: sequence}
	}
	// The session's owner, not the artifact's: a transcript can only attach to
	// an artifact this session's owner actually holds, so an artifact id the
	// model invented (or lifted from another library) fails with ErrNotFound
	// instead of writing across the tenant boundary.
	err := s.mgr.st.SaveTranscript(ctx, s.OwnerID, store.Transcript{
		ArtifactID: artifactID, SessionID: s.ID, Title: title, SessionFile: file,
		StatePrivate: statePrivate,
	})
	if err == nil && len(committedThemes) > 0 {
		err = s.mgr.st.SetTranscriptThemeChoices(ctx, s.OwnerID, artifactID, s.ID, title, encodeCommittedThemes(committedThemes))
	}
	if err != nil {
		slog.Warn("transcript save failed", slog.String("session_id", s.ID), slog.String("err", err.Error()))
		return
	}
	if sequence > 0 {
		s.persistedSequence = sequence
	}
	if snapshot.Since > 0 {
		s.mu.Lock()
		s.settledTranscript = snapshot
		s.mu.Unlock()
	}
}

func (s *Session) broadcast(line []byte) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(line) > maxEventLineBytes {
		return 0
	}
	// Own the retained bytes: a trimmed record may otherwise keep a much
	// larger reader allocation alive than the byte budget accounts for.
	s.eventSequence++
	if s.mobile != nil {
		s.mobile.observe(line)
	}
	event := StreamEvent{Sequence: s.eventSequence, Data: bytes.Clone(line)}
	s.backlog = append(s.backlog, event)
	s.backlogBytes += len(line)
	for len(s.backlog) > maxBacklog || s.backlogBytes > maxEventQueueBytes {
		s.backlogBytes -= len(s.backlog[0].Data)
		s.backlog[0] = StreamEvent{}
		s.backlog = s.backlog[1:]
	}
	for sub := range s.subs {
		sub.enqueue(event)
	}
	return event.Sequence
}

// finish marks the session closed after subprocess exit and tells subscribers.
func (s *Session) finish() {
	s.mu.Lock()
	if s.preparationTimer != nil {
		s.preparationTimer.Stop()
		s.preparationTimer = nil
	}
	s.mu.Unlock()
	// Whatever the response in flight had reported is flushed first: a
	// subprocess killed mid-turn never sends message_end, and that spend is
	// exactly the spend this ticket exists to attribute (av-2yws).
	s.clearTurnClock()
	s.flushInFlightUsage()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.decisionsClosed = true
	s.streaming = false
	s.mu.Unlock()
	s.expireInteractions("")
	// The credential dies with the process that held it.
	s.mgr.cfg.Credentials.Revoke(s.grant)
	ev, _ := json.Marshal(map[string]string{"type": "jigsmith_session_closed"})
	s.broadcast(ev)
	close(s.done)
	go s.removeScratch()
}

// removeScratch deletes the session's work directory once nothing can still
// need it: the process has exited, everything it printed has been read, and the
// last settled turn is stored. The conversation's home is the database; the
// directory held a working copy, and leaving it behind would keep a conversation
// on disk after the account that owned it was erased.
func (s *Session) removeScratch() {
	<-s.readDone
	s.mu.Lock()
	s.decisionsClosed = true
	s.mu.Unlock()
	s.activeDecisions.Wait()
	s.persisting.Wait()
	// A privacy change still being kept finishes before a resume can read the
	// record; any later one sees the session closed (SetStatePrivate).
	releasePersist, err := s.acquirePersist(context.Background())
	if err == nil {
		releasePersist()
	}
	// A dead process must not be offered as a resumable live session. Wait
	// until its final transcript is stored before freeing its identity.
	s.mgr.mu.Lock()
	if s.mgr.sessions[s.ID] == s {
		delete(s.mgr.sessions, s.ID)
	}
	s.mgr.mu.Unlock()
	if err := s.process.Release(); err != nil {
		slog.Warn("remove session scratch directory", slog.String("session_id", s.ID), slog.String("err", err.Error()))
	}
}

func (s *Session) kill() {
	s.mu.Lock()
	if s.preparationTimer != nil {
		s.preparationTimer.Stop()
		s.preparationTimer = nil
	}
	s.mu.Unlock()
	s.markStopping()
	s.expireInteractions("")
	s.mgr.cfg.Credentials.Revoke(s.grant)
	_ = s.stdin.Close()
	if s.process != nil {
		s.process.Kill()
	}
}

func (s *Session) markStopping() {
	s.mu.Lock()
	s.stopping = true
	s.finishDiagnosticsLocked(nil)
	s.interactionsStopped = true
	s.interactionEpoch++
	s.mu.Unlock()
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// paidByFor names the provider-billing side of a session for the usage
// ledger.
func paidByFor(platformPaid bool) string {
	if platformPaid {
		return store.PaidByPlatform
	}
	return store.PaidByUser
}

// MaterializeGuard writes the usage-policy screen (ext/guard.ts) and the
// prompt templates it reads into dir, for another Pi extension that imports
// it. The artifact inference worker screens platform-paid calls with the same
// screen the agent uses (Exh-hwjg), so the two can never disagree about the
// policy or how a verdict is reached.
func MaterializeGuard(dir string) error {
	src, err := extFS.ReadFile("ext/guard.ts")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "guard.ts"), src, 0o644); err != nil {
		return fmt.Errorf("materialize guard: %w", err)
	}
	return materializeExtPrompts(filepath.Join(dir, "prompts"))
}
