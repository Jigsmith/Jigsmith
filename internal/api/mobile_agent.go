package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/messages"
	"github.com/momja/Jigsmith/internal/store"
)

func (ro *Router) mobileAgentRoutes(app chi.Router) {
	app.Get("/agent", ro.mobileAgentStatus)
	app.Get("/library/{artifactID}/transcripts", ro.mobileTranscripts)
	app.Get("/library/{artifactID}/transcripts/{sessionID}", ro.getTranscript)
	app.Post("/sessions", ro.createAgentSession)
	app.Get("/sessions/{sessionID}/events", ro.mobileEvents)
	app.Post("/sessions/{sessionID}/prompt", ro.mobilePrompt)
	app.Post("/sessions/{sessionID}/answer", ro.mobileAnswer)
	app.Post("/sessions/{sessionID}/theme", ro.mobileTheme)
	app.Post("/sessions/{sessionID}/abort", ro.mobileAbort)
	app.Delete("/sessions/{sessionID}", ro.mobileCloseChat)
}

// Checking setup and reading history never spawn a process or submit a turn.
func (ro *Router) mobileAgentStatus(w http.ResponseWriter, r *http.Request) {
	owner := ownerIDFromCtx(r.Context())
	status := "ready"
	switch {
	case ro.cfg.Agent == nil:
		status = "unavailable"
	case ro.platformMode():
		if ro.cfg.Agent.ProbeCaps(r.Context(), owner) != nil {
			status = "allowance"
		}
	default:
		key, err := ro.cfg.Store.GetAgentKey(r.Context(), owner)
		if err != nil {
			mobileError(w, r, err)
			return
		}
		if key == nil || ro.cfg.Secrets == nil {
			status = "configuration"
		} else if _, err = ro.cfg.Secrets.Decrypt(key.KeyCiphertext); err != nil {
			status = "configuration"
		}
	}
	writeJSON(w, 200, map[string]string{"status": status})
}

func (ro *Router) mobileTranscripts(w http.ResponseWriter, r *http.Request) {
	rows, head, err := ro.transcriptList(r, ownerIDFromCtx(r.Context()), urlParamID(r, "artifactID"))
	if err != nil {
		mobileError(w, r, err)
		return
	}
	if head == 0 {
		mobileError(w, r, store.ErrNotFound)
		return
	}
	writeJSON(w, 200, transcriptListResponse{HeadSeq: head, Transcripts: rows})
}

// mobileRef names the conversation this request is about, as the calling
// device reads it.
func mobileRef(r *http.Request) agent.MobileRef {
	return agent.MobileRef{
		OwnerID: ownerIDFromCtx(r.Context()), DeviceID: principalFromCtx(r.Context()).Mobile.DeviceID,
		SessionID: urlParamID(r, "sessionID"), StreamID: r.URL.Query().Get("stream_id"),
	}
}

func (ro *Router) mobileSession(w http.ResponseWriter, r *http.Request) *agent.Session {
	s := ro.agentSession(w, r)
	if s == nil {
		return nil
	}
	ref := mobileRef(r)
	if !s.ServesStream(ref.DeviceID, ref.StreamID) {
		writeError(w, 404, messages.Text(requestLocale(r), "server.api.mobileagent.notActive"))
		return nil
	}
	return s
}

// This endpoint returns one bounded JSON snapshot over an authenticated
// request. It is independent of the cookie-based EventSource and its ticket
// exchange. No bearer token or question answer is placed in a URL.
func (ro *Router) mobileEvents(w http.ResponseWriter, r *http.Request) {
	if ro.cfg.Agent == nil {
		writeError(w, http.StatusServiceUnavailable, messages.Text(requestLocale(r), "server.api.agent.agentSupportNotEnabled"))
		return
	}
	if since, ok := streamSince(w, r); ok {
		ro.sendMobileChat(w, r, mobileRef(r), 200, since)
	}
}

func (ro *Router) sendMobileChat(w http.ResponseWriter, r *http.Request, ref agent.MobileRef, status int, since uint64) bool {
	chat, err := ro.cfg.Agent.MobileUpdates(r.Context(), ref, since)
	if err != nil {
		if r.Context().Err() == nil {
			writeError(w, 404, messages.Text(requestLocale(r), "server.api.mobileagent.ended"))
		}
		return false
	}
	// A device may be revoked while the request is waiting. Check the token
	// again at delivery and the owner of the actual, grant-bound artifact.
	id, err := ro.cfg.Store.AuthenticateMobile(r.Context(), ro.cfg.AppOrigin, bearerToken(r), !ro.loginEnabled())
	if err != nil {
		mobileError(w, r, err)
		return false
	}
	if id.DeviceID != ref.DeviceID || id.OwnerID != ref.OwnerID || id.Audience != store.MobileApp {
		mobileError(w, r, store.ErrMobileDenied)
		return false
	}
	tool, ok := ro.mobileChatArtifact(w, r, chat)
	if !ok {
		return false
	}
	chat.PrivateState = tool != nil && tool.AgentStatePrivate
	writeJSON(w, status, chat)
	return true
}

// mobileChatArtifact reads the artifact the chat is about, nil until it has
// one. When it has left the caller's library, the refusal is already written.
func (ro *Router) mobileChatArtifact(w http.ResponseWriter, r *http.Request, chat agent.MobileChat) (*store.Artifact, bool) {
	if chat.ArtifactID == "" {
		return nil, true
	}
	tool, err := ro.cfg.Store.GetArtifact(r.Context(), ownerIDFromCtx(r.Context()), chat.ArtifactID)
	if err == nil && tool == nil {
		err = store.ErrNotFound
	}
	if err != nil {
		mobileError(w, r, err)
	}
	return tool, err == nil
}

// savedDataAsShown checks that the agent's access to saved data is still what
// the app showed when the person sent this request. The app names it in the
// query, which servers from before the setting ignore; one that names nothing
// is not held to it.
func (ro *Router) savedDataAsShown(r *http.Request, artifactID func() string) func() error {
	shown := r.URL.Query().Get("saved_data")
	return func() error {
		if shown == "" {
			return nil
		}
		// The phone's connection can end while its reply is being delivered.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer cancel()
		private, err := ro.cfg.Store.AgentStatePrivate(ctx, ownerIDFromCtx(ctx), artifactID())
		if err != nil {
			return fmt.Errorf("%w: %w", agent.ErrPrivacyUnknown, err)
		}
		if private != (shown == "private") {
			return agent.ErrPrivacyChanged
		}
		return nil
	}
}

func (ro *Router) mobilePrompt(w http.ResponseWriter, r *http.Request) {
	s := ro.mobileSession(w, r)
	if s == nil {
		return
	}
	narrowBody(w, r, 64<<10)
	var in struct {
		RequestID string `json:"request_id"`
		Message   string `json:"message"`
		Zone      string `json:"time_zone"`
	}
	if !decodeStrictJSON(w, r, &in) {
		return
	}
	if id, err := uuid.Parse(in.RequestID); err != nil || id.String() != in.RequestID {
		writeError(w, 400, messages.Text(requestLocale(r), "server.api.mobileagent.uniqueRequest"))
		return
	}
	if _, err := (agentPromptRequest{Message: in.Message, TimeZone: in.Zone}).validate(requestLocale(r)); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if err := s.MobilePrompt(r.Context(), in.RequestID, in.Message, in.Zone, ro.savedDataAsShown(r, s.ArtifactID)); err != nil {
		writeMobilePromptError(w, r, err)
		return
	}
	writeJSON(w, 202, map[string]bool{"accepted": true})
}

func writeMobilePromptError(w http.ResponseWriter, r *http.Request, err error) {
	var limit *agent.CapRefusal
	switch {
	case errors.Is(err, agent.ErrPrivacyUnknown):
		serverError(w, r, "read agent saved-data privacy", err)
	case errors.Is(err, agent.ErrPrivacyChanged):
		writePrivacyChanged(w, r, r.URL.Query().Get("saved_data") != "private", 0)
	case errors.As(err, &limit):
		writeError(w, 429, limit.Message())
	case errors.Is(err, agent.ErrMobilePrompt), errors.Is(err, agent.ErrQuestionPending), errors.Is(err, agent.ErrThemePending), errors.Is(err, agent.ErrPromptWhileRunning), errors.Is(err, agent.ErrInteractionStopping):
		writeError(w, 409, messages.Text(requestLocale(r), "server.api.mobileagent.checkChat"))
	default:
		writeError(w, 502, messages.Text(requestLocale(r), "server.api.mobileagent.unconfirmed"))
	}
}

func (ro *Router) mobileAnswer(w http.ResponseWriter, r *http.Request) {
	paused, waiting := ro.pausedMobileChat(r)
	var s *agent.Session
	if !waiting {
		if s = ro.mobileSession(w, r); s == nil {
			return
		}
	}
	// Four answers of 8,000 characters each, whatever the script.
	narrowBody(w, r, 160<<10)
	var in struct {
		ID       string                 `json:"id"`
		Revision uint64                 `json:"revision"`
		Action   string                 `json:"action"`
		Answers  []agent.QuestionAnswer `json:"answers"`
		Message  string                 `json:"message"`
	}
	if !decodeStrictJSON(w, r, &in) {
		return
	}
	action := agent.QuestionAction{Revision: in.Revision, Action: in.Action, Response: agent.QuestionResponse{Answers: in.Answers, Message: in.Message}}
	if waiting {
		if _, ok := ro.mobileChatArtifact(w, r, paused); ok {
			ro.answerPausedMobile(w, r, paused, in.ID, action)
		}
		return
	}
	if err := ro.savedDataAsShown(r, s.ArtifactID)(); err != nil {
		writeMobilePromptError(w, r, err)
		return
	}
	err := s.RespondQuestions(r.Context(), in.ID, action)
	if !writeInteractionResult(w, r, err) {
		writeError(w, 502, messages.Text(requestLocale(r), "server.api.mobileagent.checkQuestion"))
	}
}

func (ro *Router) pausedMobileChat(r *http.Request) (agent.MobileChat, bool) {
	if ro.cfg.Agent == nil {
		return agent.MobileChat{}, false
	}
	return ro.cfg.Agent.MobilePaused(mobileRef(r))
}

// answerPausedMobile answers a question whose process reached the idle limit.
// The request restarts under the owner's current key and allowance.
func (ro *Router) answerPausedMobile(w http.ResponseWriter, r *http.Request, paused agent.MobileChat, id string, action agent.QuestionAction) {
	account, ok := ro.agentSessionOpts(w, r)
	if !ok {
		return
	}
	held := ro.savedDataAsShown(r, func() string { return paused.ArtifactID })
	err := ro.cfg.Agent.AnswerPausedMobile(r.Context(), mobileRef(r), id, action, account, held)
	switch {
	case errors.Is(err, agent.ErrSessionLive):
		err = agent.ErrInteractionBusy
	case errors.Is(err, agent.ErrSessionLimit), errors.Is(err, agent.ErrInstanceSessionLimit):
		writeAgentCreateError(w, r, "restart paused conversation", err)
		return
	}
	if !writeInteractionResult(w, r, err) {
		writeMobilePromptError(w, r, err)
	}
}

func (ro *Router) mobileTheme(w http.ResponseWriter, r *http.Request) {
	s := ro.mobileSession(w, r)
	if s == nil {
		return
	}
	narrowBody(w, r, 2048)
	var in struct {
		ID string `json:"id"`
		themeAction
	}
	if !decodeStrictJSON(w, r, &in) {
		return
	}
	if err := ro.savedDataAsShown(r, s.ArtifactID)(); err != nil {
		writeMobilePromptError(w, r, err)
		return
	}
	ro.applyThemeAction(w, r, s, in.ID, in.themeAction)
}

func (ro *Router) mobileAbort(w http.ResponseWriter, r *http.Request) {
	s := ro.stopMobileChat(w, r)
	if s == nil {
		return
	}
	if err := s.Abort(r.Context()); err != nil {
		writeError(w, 502, messages.Text(requestLocale(r), "server.api.mobileagent.checkStop"))
		return
	}
	w.WriteHeader(204)
}

func (ro *Router) mobileCloseChat(w http.ResponseWriter, r *http.Request) {
	s := ro.stopMobileChat(w, r)
	if s == nil {
		return
	}
	ro.cfg.Agent.CloseProcess(s)
	ro.sseTickets.Forget(s.ID)
	w.WriteHeader(204)
}

// stopMobileChat returns the process still to be stopped. When there is none,
// it has answered the request.
func (ro *Router) stopMobileChat(w http.ResponseWriter, r *http.Request) *agent.Session {
	if ro.cfg.Agent == nil {
		return ro.mobileSession(w, r)
	}
	s, found := ro.cfg.Agent.StopMobile(mobileRef(r))
	switch {
	case s != nil:
	case found:
		w.WriteHeader(http.StatusNoContent)
	default:
		writeError(w, 404, messages.Text(requestLocale(r), "server.api.mobileagent.notActive"))
	}
	return s
}
