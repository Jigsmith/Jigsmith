package agent

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/momja/Jigsmith/internal/agentrun"
)

// A finished turn is announced only once its conversation has been read back
// from the machine Pi runs on, so that losing the machine cannot lose a turn
// people were told is finished. Reading can take a while. Until it is done,
// events queue behind the turn on their way to subscribers. Pi's output is
// still handled as it arrives, so replies, limits and usage never wait.

// historyLimit bounds one read of the conversation. A lost connection is
// noticed sooner; this is for a worker that is there and does not answer.
const historyLimit = 2 * time.Minute

// settledTurn is a finished turn and, once read, the conversation up to it.
type settledTurn struct {
	line       []byte // the event that announces it
	artifactID string
	size       int64
	file       string
	sequence   uint64
}

// heldEvent waits to reach subscribers. A turn is itself an event, and what
// the ones after it wait for. The first held event is always a turn.
type heldEvent struct {
	line []byte
	turn *settledTurn
}

// broadcast sends one event to subscribers, after those already waiting.
func (s *Session) broadcast(line []byte) {
	if len(line) > maxEventLineBytes {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.held) == 0 {
		s.deliverLocked(line)
		return
	}
	s.held = append(s.held, heldEvent{line: bytes.Clone(line)})
	s.heldBytes += len(line)
	// Over budget the oldest events go, as they do from a slow client's queue.
	for len(s.held) > maxBacklog || s.heldBytes > maxEventQueueBytes {
		oldest := slices.IndexFunc(s.held, func(e heldEvent) bool { return e.turn == nil })
		if oldest < 0 {
			return
		}
		s.heldBytes -= len(s.held[oldest].line)
		s.held = slices.Delete(s.held, oldest, oldest+1)
	}
}

func (s *Session) deliverLocked(line []byte) uint64 {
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

// settle announces and stores a finished turn once its conversation is read.
func (s *Session) settle(turn settledTurn) {
	turn.line = bytes.Clone(turn.line)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.held = append(s.held, heldEvent{turn: &turn})
	if len(s.held) == 1 {
		s.publishing.Go(func() { s.publishTurns(&turn) })
	}
}

// publishTurns reads one conversation at a time, so a session never holds more
// than the one being read, the one being saved and the one to save next.
func (s *Session) publishTurns(turn *settledTurn) {
	for turn != nil {
		ctx, cancel := context.WithTimeout(context.Background(), historyLimit)
		file, err := s.process.History(ctx, turn.size)
		cancel()
		if err != nil {
			slog.Warn("transcript read failed", slog.String("session_id", s.ID), slog.String("err", err.Error()))
		}
		lost := errors.Is(err, agentrun.ErrLost) || errors.Is(err, context.DeadlineExceeded)
		if lost {
			s.kill()
		}
		turn.file = file
		turn = s.release(turn, !lost)
	}
}

// release sends the first held turn, unless it was lost with its machine, and
// the events behind it. It returns the turn they stop at, if any.
func (s *Session) release(turn *settledTurn, announce bool) *settledTurn {
	s.mu.Lock()
	defer s.mu.Unlock()
	if announce {
		turn.sequence = s.deliverLocked(turn.line)
		if turn.file != "" { // else unreadable, or Pi has written nothing yet
			s.saveLocked(turn)
		}
	}
	for i, event := range s.held[1:] {
		if event.turn != nil {
			s.held = slices.Clone(s.held[1+i:])
			return event.turn
		}
		s.deliverLocked(event.line)
		s.heldBytes -= len(event.line)
	}
	s.held = nil
	return nil
}

// saveLocked stores the conversation when the gate allows. A newer one holds
// everything an older one does, so it replaces one still waiting.
func (s *Session) saveLocked(turn *settledTurn) {
	waiting := s.unsaved != nil
	s.unsaved = turn
	if waiting {
		return
	}
	s.persisting.Go(func() {
		releasePersist, _ := s.acquirePersist(context.Background())
		defer releasePersist()
		s.mu.Lock()
		turn := s.unsaved
		s.unsaved = nil
		s.mu.Unlock()
		s.persistTranscript(turn.artifactID, turn.sequence, turn.size, turn.file)
	})
}
