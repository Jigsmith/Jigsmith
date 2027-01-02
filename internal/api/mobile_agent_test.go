package api

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/momja/Jigsmith/internal/agent"
	"github.com/momja/Jigsmith/internal/store"
	"github.com/stretchr/testify/require"
)

type mobileChatHarness struct {
	*piHarness
	t      *testing.T
	device store.MobileGrant
	chat   agent.MobileChat
}

func (m *mobileChatHarness) call(token, method, path string, body any) *httptest.ResponseRecorder {
	m.t.Helper()
	return doWithToken(m.t, m.router, method, mobileRoot+path, token, body)
}

func (m *mobileChatHarness) path(suffix string) string {
	return "/sessions/" + m.chat.SessionID + suffix + "?stream_id=" + m.chat.StreamID
}

func (m *mobileChatHarness) wait(until func(agent.MobileChat) bool) {
	m.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !until(m.chat) && time.Now().Before(deadline) {
		path := m.path("/events") + fmt.Sprintf("&since=%d", m.chat.Revision)
		response := m.call(m.device.App.Access, "GET", path, nil)
		for _, forbidden := range []string{"toolResult", "<!doctype", "session_file", "provider", "jigsmith-mock", "water.v1\\\":", "Authorization", "sse_ticket", "api_key", "toolCallId"} {
			require.NotContains(m.t, response.Body.String(), forbidden)
		}
		state := homeJSON[agent.MobileChat](m.t, response, 200)
		require.GreaterOrEqual(m.t, state.Revision, m.chat.Revision)
		m.chat = state
	}
	require.True(m.t, until(m.chat), "phase %s tools %v", m.chat.Phase, m.llm.toolCallNames())
}

func newMobileChatHarness(t *testing.T) *mobileChatHarness {
	t.Helper()
	h := newPlatformPiHarness(t)
	m := &mobileChatHarness{piHarness: h, t: t, device: pairLegacyDevice(t, h.router)}
	require.JSONEq(t, `{"status":"ready"}`, m.call(m.device.App.Access, "GET", "/agent", nil).Body.String())
	m.chat = homeJSON[agent.MobileChat](t, m.call(m.device.App.Access, "POST", "/sessions", map[string]string{}), 201)
	t.Cleanup(func() { h.router.cfg.Agent.Close(defaultOwnerID, m.chat.SessionID) })
	return m
}

func TestMobileChatCreateReconnectAndRevoke(t *testing.T) {
	m := newMobileChatHarness(t)
	token := m.device.App.Access
	other := pairLegacyDevice(t, m.router)
	require.Equal(t, 403, m.call(m.device.Widget.Access, "POST", "/sessions", map[string]string{}).Code)
	require.Equal(t, 400, m.call(token, "POST", "/sessions", map[string]string{"provider": "jigsmith-mock"}).Code)
	require.Equal(t, 404, m.call(token, "GET", "/sessions/"+m.chat.SessionID+"/events", nil).Code)
	require.Equal(t, 404, m.call(other.App.Access, "GET", m.path("/events"), nil).Code)
	require.Equal(t, 404, m.call(other.App.Access, "POST", m.path("/abort"), nil).Code)
	require.Equal(t, 404, m.call(other.App.Access, "DELETE", m.path(""), nil).Code)
	require.Equal(t, 403, m.call(m.device.Widget.Access, "GET", m.path("/events"), nil).Code)
	turn := map[string]string{"message": "Make me a water tracker with a goal of eight glasses and a one-tap button", "time_zone": "America/New_York", "request_id": uuid.NewString()}
	send := func() int { return m.call(token, "POST", m.path("/prompt"), turn).Code }
	require.Equal(t, 202, send())
	// Even if the app missed all stream events and the HTTP response, the
	// next read is a complete replacement and the original turn is unique.
	m.wait(func(c agent.MobileChat) bool {
		return c.HomeSaved == 1 && c.Phase == "ready" && c.LastRequest == turn["request_id"]
	})
	require.Equal(t, 202, send())
	turn["message"] = "send something else"
	require.Equal(t, 409, send())
	require.Equal(t, 2, headSeq(t, m.router, m.chat.ArtifactID))
	require.Len(t, messagesWithRole(lastTurn(t, m.llm), "user"), 1)
	require.Contains(t, m.chat.Messages[0].Text, "water tracker")
	require.Contains(t, m.chat.Messages[len(m.chat.Messages)-1].Text, "Home Screen")
	require.Equal(t, 2, int(m.chat.Saved))
	keptConversation(t, m.router, m.chat.ArtifactID, m.chat.SessionID, 1)
	root := "/library/" + m.chat.ArtifactID + "/transcripts"
	history := homeJSON[transcriptListResponse](t, m.call(token, "GET", root, nil), 200)
	require.Len(t, history.Transcripts, 1)
	require.Equal(t, 200, m.call(token, "GET", root+"/"+m.chat.SessionID, nil).Code)
	require.Equal(t, 403, m.call(m.device.Widget.Access, "GET", root, nil).Code)
	resume := map[string]string{"resume_session_id": m.chat.SessionID, "artifact_id": m.chat.ArtifactID}
	require.Equal(t, 409, m.call(other.App.Access, "POST", "/sessions", resume).Code)
	require.Equal(t, 200, m.call(token, "POST", "/sessions", resume).Code)
	require.Equal(t, 204, m.call(token, "POST", "/logout", nil).Code)
	require.Nil(t, m.router.cfg.Agent.Get(defaultOwnerID, m.chat.SessionID))
	require.Equal(t, 401, m.call(token, "GET", m.path("/events"), nil).Code)
}

func TestMobileChatQuestionsAndCancel(t *testing.T) {
	m := newMobileChatHarness(t)
	token := m.device.App.Access
	ask := func() {
		body := map[string]string{"message": "mock-ask-questions-mixed", "request_id": uuid.NewString()}
		require.Equal(t, 202, m.call(token, "POST", m.path("/prompt"), body).Code)
		m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })
	}
	ask()
	q := m.chat.Pending
	require.Len(t, q.Questions, 3)
	require.True(t, q.Questions[1].MultiSelect)
	reply := map[string]any{"id": q.ID, "action": "message", "revision": q.Revision, "message": "Use the weekly view, please."}
	require.Equal(t, 403, m.call(m.device.Widget.Access, "POST", m.path("/answer"), reply).Code)
	require.Equal(t, 204, m.call(token, "POST", m.path("/answer"), reply).Code)
	require.Equal(t, 409, m.call(token, "POST", m.path("/answer"), reply).Code)
	m.wait(func(c agent.MobileChat) bool { return c.Pending == nil && c.Phase == "ready" })
	require.Contains(t, strings.Join(m.llm.messagesInRole("tool"), "\n"), "Use the weekly view")
	ask()
	require.Equal(t, 204, m.call(token, "POST", m.path("/abort"), nil).Code)
	m.wait(func(c agent.MobileChat) bool { return c.Pending == nil && c.Phase != "working" })
	require.Equal(t, 204, m.call(token, "DELETE", m.path(""), nil).Code)
}

func TestMobileChatStatusAndHistoryAreFree(t *testing.T) {
	f := newHomeFixture(t)
	owner := f.pair(f.ownerTwo)
	stranger := f.pair(f.ownerOne)
	require.JSONEq(t, `{"status":"unavailable"}`, f.call(owner, "GET", "/agent", nil).Body.String())
	require.Equal(t, 503, f.call(owner, "POST", "/sessions", map[string]any{}).Code)
	history := "/library/" + f.artifactTwo + "/transcripts"
	require.Equal(t, 404, f.call(stranger, "GET", history, nil).Code)
	require.Equal(t, 404, f.call(stranger, "GET", history+"/none", nil).Code)
	require.Equal(t, 200, f.call(owner, "GET", history, nil).Code)
	require.Equal(t, 403, doWithToken(t, f.ro, "GET", mobileRoot+"/agent", owner.Widget.Access, nil).Code)
	var data map[string]any
	require.NoError(t, json.Unmarshal(f.call(owner, "GET", history, nil).Body.Bytes(), &data))
	require.Len(t, data["transcripts"], 1)
	require.Nil(t, f.ro.cfg.Agent)
}

// modify starts a chat about an existing artifact, as a build of the app that
// can show the cards named.
func (m *mobileChatHarness) modify(artifact, cards string) {
	m.t.Helper()
	path := "/sessions"
	if cards != "" {
		path += "?cards=" + cards
	}
	m.chat = homeJSON[agent.MobileChat](m.t, m.call(m.device.App.Access, "POST", path, map[string]string{"artifact_id": artifact}), 201)
	session := m.chat.SessionID
	m.t.Cleanup(func() { m.router.cfg.Agent.Close(defaultOwnerID, session) })
}

func (m *mobileChatHarness) prompt(message string) {
	m.t.Helper()
	body := map[string]string{"message": message, "request_id": uuid.NewString()}
	require.Equal(m.t, 202, m.call(m.device.App.Access, "POST", m.path("/prompt"), body).Code)
}

func TestMobileThemeChoice(t *testing.T) {
	m := newMobileChatHarness(t)
	token := m.device.App.Access
	artifact := createArtifact(t, m.router, map[string]any{"title": "Theme demo", "body": counterBody})
	m.modify(artifact, "theme")
	ask := func() map[string]any {
		m.prompt("mock-choose-theme")
		m.wait(func(c agent.MobileChat) bool { return c.Theme != nil })
		return map[string]any{"id": m.chat.Theme.ID, "revision": m.chat.Theme.Revision}
	}
	choice := ask()
	send := func(action, look string) int {
		body := map[string]any{"action": action, "look": look}
		for key, value := range choice {
			body[key] = value
		}
		return m.call(token, "POST", m.path("/theme"), body).Code
	}
	require.Equal(t, 400, send("choose", "midnight"))
	require.Equal(t, 400, send("cancel", "tide"))
	require.Equal(t, 403, m.call(m.device.Widget.Access, "POST", m.path("/theme"), choice).Code)
	require.Equal(t, 204, send("choose", "tide"))
	require.Equal(t, 409, send("choose", "grove"))
	require.Equal(t, "tide", artifactLook(t, m.piHarness, artifact))
	themes := func(c agent.MobileChat) (rows []agent.ThemeRequest) {
		for _, row := range c.Messages {
			if row.Theme != nil {
				rows = append(rows, *row.Theme)
			}
		}
		return rows
	}
	m.wait(func(c agent.MobileChat) bool { return c.Theme == nil && c.Phase == "ready" })
	require.Equal(t, []agent.ThemeRequest{{Look: "tide"}}, themes(m.chat))
	choice = ask()
	require.Equal(t, 204, send("cancel", ""))
	m.wait(func(c agent.MobileChat) bool { return c.Theme == nil && c.Phase == "ready" })
	require.Equal(t, []agent.ThemeRequest{{Look: "tide"}, {Cancelled: true}}, themes(m.chat))
	require.Equal(t, "tide", artifactLook(t, m.piHarness, artifact))
}

// A build from before the card would wait on it forever, so its agent never
// gets the tool.
func TestMobileThemeCardNeedsAnAppThatCanShowIt(t *testing.T) {
	m := newMobileChatHarness(t)
	m.modify(createArtifact(t, m.router, map[string]any{"title": "Theme demo", "body": counterBody}), "")
	m.prompt("mock-choose-theme")
	m.wait(func(c agent.MobileChat) bool { return c.LastRequest != "" && (c.Phase == "ready" || c.Theme != nil) })
	require.Nil(t, m.chat.Theme)
}

func TestMobileQuestionSurvivesTheIdleLimit(t *testing.T) {
	m := newMobileChatHarness(t)
	token := m.device.App.Access
	m.prompt("mock-ask-questions after a break")
	m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })
	before := m.chat
	process := m.router.cfg.Agent.Get(defaultOwnerID, before.SessionID).StreamID
	m.router.cfg.Agent.ReapIdleBefore(time.Now().Add(time.Minute))
	require.Eventually(t, func() bool { return m.router.cfg.Agent.Get(defaultOwnerID, before.SessionID) == nil }, 5*time.Second, 10*time.Millisecond)
	require.Equal(t, before, homeJSON[agent.MobileChat](t, m.call(token, "GET", m.path("/events"), nil), 200))
	reopened := m.call(token, "POST", "/sessions", map[string]string{"resume_session_id": before.SessionID, "artifact_id": before.ArtifactID})
	require.Equal(t, before, homeJSON[agent.MobileChat](t, reopened, 200))

	reply := map[string]any{"id": before.Pending.ID, "revision": before.Pending.Revision, "action": "answer", "answers": []map[string]any{
		{"id": "view", "selected": []string{"Simple list"}}, {"id": "goal", "text": "Meals after a break"},
	}}
	require.Equal(t, 403, m.call(m.device.Widget.Access, "POST", m.path("/answer"), reply).Code)
	require.Equal(t, 404, m.call(pairLegacyDevice(t, m.router).App.Access, "POST", m.path("/answer"), reply).Code)
	require.Eventually(t, func() bool { return m.call(token, "POST", m.path("/answer"), reply).Code == 204 }, 10*time.Second, 50*time.Millisecond)
	m.wait(func(c agent.MobileChat) bool { return c.Phase == "ready" && c.Pending == nil })
	require.Equal(t, before.StreamID, m.chat.StreamID)
	require.NotEqual(t, process, m.router.cfg.Agent.Get(defaultOwnerID, before.SessionID).StreamID)
	rows := m.chat.Messages
	require.Contains(t, rows[len(rows)-1].Text, "simple list for meals after a break")
	require.Equal(t, "questions", rows[len(rows)-2].Role)
	require.Equal(t, "Meals after a break", rows[len(rows)-2].Questions.Answers[1].Text)
	require.Len(t, messagesWithRole(lastTurn(t, m.llm), "user"), 1)

	m.prompt("mock-ask-questions after a break")
	m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })
	m.router.cfg.Agent.ReapIdleBefore(time.Now().Add(time.Minute))
	require.Equal(t, 204, m.call(token, "POST", m.path("/abort"), nil).Code)
	require.Equal(t, 404, m.call(token, "GET", m.path("/events"), nil).Code)
}

// A change the person has not seen refuses what they send, until the app has
// shown it. That holds for a prompt, an answer, and an answer that restarts.
func TestMobileChatHoldsToTheSavedDataSettingShown(t *testing.T) {
	m := newMobileChatHarness(t)
	token := m.device.App.Access
	artifact := createArtifact(t, m.router, map[string]any{"title": "Meals", "body": counterBody})
	m.modify(artifact, "theme")
	require.False(t, m.chat.PrivateState)
	keepPrivate := func(private bool) {
		homeJSON[mobileSettings](t, m.call(token, "PATCH", "/library/"+artifact+"/settings", map[string]any{"agent_state_private": private}), 200)
	}
	refused := func(response *httptest.ResponseRecorder, private bool) {
		t.Helper()
		body := homeJSON[map[string]any](t, response, 409)
		require.Equal(t, "privacy_changed", body["code"])
		require.Equal(t, private, body["private_state"])
	}
	revision := m.chat.Revision
	keepPrivate(true)
	m.wait(func(c agent.MobileChat) bool { return c.Revision > revision })
	require.True(t, m.chat.PrivateState)

	prompt := map[string]string{"message": "mock-ask-questions after a break", "request_id": uuid.NewString()}
	refused(m.call(token, "POST", m.path("/prompt")+"&saved_data=shared", prompt), true)
	require.Empty(t, m.llm.messagesInRole("user"))
	require.Equal(t, 202, m.call(token, "POST", m.path("/prompt")+"&saved_data=private", prompt).Code, "the same request can be sent again")
	m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })

	keepPrivate(false)
	skip := map[string]any{"id": m.chat.Pending.ID, "revision": m.chat.Pending.Revision, "action": "skip"}
	refused(m.call(token, "POST", m.path("/answer")+"&saved_data=private", skip), false)
	m.router.cfg.Agent.ReapIdleBefore(time.Now().Add(time.Minute))
	require.Eventually(t, func() bool { return m.router.cfg.Agent.Get(defaultOwnerID, m.chat.SessionID) == nil }, 5*time.Second, 10*time.Millisecond)
	refused(m.call(token, "POST", m.path("/answer")+"&saved_data=private", skip), false)
	keepPrivate(true)
	revision = m.chat.Revision
	m.wait(func(c agent.MobileChat) bool { return c.Revision > revision && c.PrivateState })
	require.NotNil(t, m.chat.Pending)
	reply := map[string]any{"id": m.chat.Pending.ID, "revision": m.chat.Pending.Revision, "action": "answer", "answers": []map[string]any{
		{"id": "view", "selected": []string{"Simple list"}}, {"id": "goal", "text": "Meals after a break"},
	}}
	require.Eventually(t, func() bool {
		return m.call(token, "POST", m.path("/answer")+"&saved_data=private", reply).Code == 204
	}, 10*time.Second, 50*time.Millisecond)
	m.wait(func(c agent.MobileChat) bool { return c.Phase == "ready" && c.Pending == nil })
}

// A question the person skipped stays in the conversation, and a later restart
// still tells the agent about it.
func TestMobileSkippedQuestionIsKept(t *testing.T) {
	m := newMobileChatHarness(t)
	m.prompt("mock-ask-questions")
	m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })
	skip := map[string]any{"id": m.chat.Pending.ID, "revision": m.chat.Pending.Revision, "action": "skip"}
	require.Equal(t, 204, m.call(m.device.App.Access, "POST", m.path("/answer"), skip).Code)
	m.wait(func(c agent.MobileChat) bool { return c.Phase == "ready" && c.Pending == nil })
	require.True(t, slices.ContainsFunc(m.chat.Messages, func(row agent.TranscriptMessage) bool {
		return row.Questions != nil && row.Questions.Cancelled
	}))
}

func TestMobileAnswersFitAtTheirLongest(t *testing.T) {
	m := newMobileChatHarness(t)
	m.prompt("mock-ask-questions-mixed")
	m.wait(func(c agent.MobileChat) bool { return c.Pending != nil })
	var answers []map[string]any
	for _, question := range m.chat.Pending.Questions {
		answers = append(answers, map[string]any{"id": question.ID, "text": strings.Repeat("🍲", 8000)})
	}
	reply := map[string]any{"id": m.chat.Pending.ID, "revision": m.chat.Pending.Revision, "action": "answer", "answers": answers}
	require.Equal(t, 204, m.call(m.device.App.Access, "POST", m.path("/answer"), reply).Code)
}
