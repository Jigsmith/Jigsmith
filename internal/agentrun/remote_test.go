package agentrun

import (
	"bufio"
	"context"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testToken = "shared-token"

// echoPi answers each input line with the session file it names, or the line.
const echoPi = `#!/bin/sh
echo "pid $$"
while read -r line; do
  case "$line" in
    cat*) cat "$HOME/${line#cat }" 2>/dev/null || echo missing ;;
    env*) printenv "${line#env }" || echo unset ;;
    save*) echo "${line#save }" >> "$HOME/session.jsonl"; echo saved ;;
    exit) exit 0 ;;
    *) echo "echo $line" ;;
  esac
done
`

func fakePi(t *testing.T, script string) Local {
	t.Helper()
	path := filepath.Join(t.TempDir(), "pi")
	require.NoError(t, os.WriteFile(path, []byte(script), 0o700))
	return Local{PiBin: path, Root: t.TempDir()}
}

func serveWorker(t *testing.T, local Local, sessions int) (*Worker, *httptest.Server) {
	t.Helper()
	worker := NewWorker(local, testToken, sessions)
	server := httptest.NewServer(worker)
	t.Cleanup(server.Close)
	return worker, server
}

func remoteTo(t *testing.T, address string) *Remote {
	t.Helper()
	remote, err := NewRemote(address, testToken)
	require.NoError(t, err)
	return remote
}

// conversation is a started process and its output, line by line.
type conversation struct {
	Process
	t      *testing.T
	output *bufio.Reader
	pid    int
}

func startConversation(t *testing.T, runner Runner, spec Spec) *conversation {
	t.Helper()
	process, err := runner.Start(t.Context(), spec)
	require.NoError(t, err)
	c := &conversation{Process: process, t: t, output: bufio.NewReader(process.Stdout())}
	_, err = fmt.Sscanf(c.line(), "pid %d", &c.pid)
	require.NoError(t, err)
	t.Cleanup(func() { c.Kill(); c.Wait(); _ = c.Release() })
	return c
}

func (c *conversation) line() string {
	c.t.Helper()
	line, err := c.output.ReadString('\n')
	require.NoError(c.t, err)
	return strings.TrimSuffix(line, "\n")
}

func (c *conversation) ask(line string) string {
	c.t.Helper()
	_, err := io.WriteString(c.Stdin(), line+"\n")
	require.NoError(c.t, err)
	return c.line()
}

func assertGone(t *testing.T, pid int, root string) {
	t.Helper()
	assert.Eventually(t, func() bool {
		entries, err := os.ReadDir(root)
		return syscall.Kill(pid, 0) != nil && err == nil && len(entries) == 0
	}, 10*time.Second, 10*time.Millisecond, "Pi or its files outlived the session")
}

// Both runners keep the same contract, so internal/agent cannot tell them apart.
func TestRunnersBehaveTheSame(t *testing.T) {
	t.Setenv("OPERATOR_SECRET", "never")
	for _, remote := range []bool{false, true} {
		t.Run(fmt.Sprintf("remote=%t", remote), func(t *testing.T) {
			local := fakePi(t, echoPi)
			var runner Runner = local
			if remote {
				_, server := serveWorker(t, local, 1)
				runner = remoteTo(t, server.URL)
			}
			// Larger than one frame, so it also proves messages are rejoined.
			history := strings.Repeat("{\"turn\":1}\n", 20_000)
			c := startConversation(t, runner, Spec{
				Files:   map[string]string{"prompts/policy.tmpl": "be kind\n"},
				Env:     map[string]string{"SESSION_FACT": "yes", "HOME": "/elsewhere"},
				FileEnv: map[string]string{"ZONE_FILE": "zone"},
				History: history,
			})

			assert.Equal(t, "echo hello", c.ask("hello"))
			assert.Equal(t, "be kind", c.ask("cat prompts/policy.tmpl"))
			assert.Equal(t, "yes", c.ask("env SESSION_FACT"))
			assert.Equal(t, "unset", c.ask("env OPERATOR_SECRET"))
			home := c.ask("env HOME")
			assert.Equal(t, local.Root, filepath.Dir(home), "the runner owns HOME")
			assert.Equal(t, filepath.Join(home, "zone"), c.ask("env ZONE_FILE"))

			// A file change is in force for the input that follows it.
			for i := range 20 {
				require.NoError(t, c.WriteFile("zone", fmt.Appendf(nil, "zone-%d\n", i)))
				require.Equal(t, fmt.Sprintf("zone-%d", i), c.ask("cat zone"))
			}
			require.NoError(t, c.RemoveFile("zone"))
			require.NoError(t, c.RemoveFile("zone"))
			assert.Equal(t, "missing", c.ask("cat zone"))

			assert.Equal(t, "saved", c.ask("save turn-2"))
			got, err := c.History(t.Context(), 0)
			require.NoError(t, err)
			assert.Equal(t, history+"turn-2\n", got)
			got, err = c.History(t.Context(), int64(len(history)))
			require.NoError(t, err)
			assert.Equal(t, history, got)
			_, err = c.History(t.Context(), int64(len(history))+100)
			require.ErrorContains(t, err, "settled prefix")

			// The last turn is still readable after Pi has gone.
			_, err = io.WriteString(c.Stdin(), "exit\n")
			require.NoError(t, err)
			_, err = c.output.ReadString('\n')
			require.ErrorIs(t, err, io.EOF)
			c.Wait()
			got, err = c.History(t.Context(), 0)
			require.NoError(t, err)
			assert.Equal(t, history+"turn-2\n", got)
			require.NoError(t, c.Release())
			assertGone(t, c.pid, local.Root)
		})
	}
}

// A worker that accepts connections and never answers leaves time for others.
func TestAWorkerThatHangsIsPassedOver(t *testing.T) {
	t.Parallel()
	_, server := serveWorker(t, fakePi(t, echoPi), 1)
	hanging, err := net.Listen("tcp", "127.0.0.2:"+server.URL[strings.LastIndex(server.URL, ":")+1:])
	require.NoError(t, err)
	defer hanging.Close()
	tried := make(chan struct{}, 100)
	go func() {
		for {
			conn, err := hanging.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			tried <- struct{}{}
		}
	}()
	remote := remoteTo(t, server.URL)
	remote.lookup = func(context.Context, string) ([]string, error) { return []string{"127.0.0.1", "127.0.0.2"}, nil }
	for len(tried) == 0 { // the order is random
		process, err := remote.Start(t.Context(), Spec{})
		require.NoError(t, err)
		process.Kill()
		_ = process.Wait()
		require.NoError(t, process.Release())
	}
}

// A load balancer can accept a connection before a sleeping worker is up.
func TestASleepingWorkerIsWaitedFor(t *testing.T) {
	t.Parallel()
	_, server := serveWorker(t, fakePi(t, echoPi), 1)
	balancer, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer balancer.Close()
	go func() {
		front, err := balancer.Accept()
		if err != nil {
			return
		}
		defer front.Close()
		time.Sleep(dialLimit + time.Second)
		back, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			return
		}
		defer back.Close()
		go func() { _, _ = io.Copy(back, front) }()
		_, _ = io.Copy(front, back)
	}()
	c := startConversation(t, remoteTo(t, "http://"+balancer.Addr().String()), Spec{})
	assert.Equal(t, "echo hello", c.ask("hello"))
}

// Refusing one message must not cost the conversation.
func TestAMessageTooLargeForAWorkerIsRefusedAlone(t *testing.T) {
	_, server := serveWorker(t, fakePi(t, echoPi), 1)
	c := startConversation(t, remoteTo(t, server.URL), Spec{})
	tooLarge := make([]byte, maxMessage)
	require.ErrorIs(t, c.WriteFile("selection.json", tooLarge), ErrTooLarge)
	n, err := c.Stdin().Write(tooLarge)
	require.ErrorIs(t, err, ErrTooLarge)
	assert.Zero(t, n)
	assert.Equal(t, "echo still here", c.ask("still here"))
}

// The process can be reaped before anyone has read what it printed last.
func TestFinalOutputOutlivesTheProcess(t *testing.T) {
	local := fakePi(t, "#!/bin/sh\necho first\necho last\n")
	_, server := serveWorker(t, local, 1)
	for name, runner := range map[string]Runner{"local": local, "remote": remoteTo(t, server.URL)} {
		process, err := runner.Start(t.Context(), Spec{})
		require.NoError(t, err)
		process.Wait()
		output, err := io.ReadAll(process.Stdout())
		require.NoError(t, err, name)
		assert.Equal(t, "first\nlast\n", string(output), name)
		require.NoError(t, process.Release())
	}
}

// countedHistory reports how many conversations are being read at once.
type countedHistory struct {
	Process
	reading chan struct{}
	finish  chan struct{}
}

func (p countedHistory) History(context.Context, int64) (string, error) {
	p.reading <- struct{}{}
	<-p.finish
	return "", nil
}

type countedRunner struct {
	Local
	history countedHistory
}

func (r countedRunner) Start(ctx context.Context, spec Spec) (Process, error) {
	process, err := r.Local.Start(ctx, spec)
	return countedHistory{process, r.history.reading, r.history.finish}, err
}

func TestAWorkerSendsFewConversationsAtOnce(t *testing.T) {
	const sessions = maxHistoryReads + 2
	history := countedHistory{reading: make(chan struct{}, sessions), finish: make(chan struct{})}
	server := httptest.NewServer(NewWorker(countedRunner{fakePi(t, echoPi), history}, testToken, sessions))
	t.Cleanup(server.Close)
	remote := remoteTo(t, server.URL)
	answers := make(chan error, sessions)
	for range sessions {
		c := startConversation(t, remote, Spec{})
		go func() { _, err := c.History(context.Background(), 0); answers <- err }()
	}
	for range maxHistoryReads {
		<-history.reading
	}
	time.Sleep(100 * time.Millisecond)
	assert.Empty(t, history.reading, "the rest wait")
	close(history.finish)
	for range sessions {
		require.NoError(t, <-answers)
	}
}

func TestAPiThatCannotStartIsAnError(t *testing.T) {
	t.Parallel()
	local := Local{PiBin: "/no/such/pi", Root: t.TempDir()}
	_, server := serveWorker(t, local, 1)
	for _, runner := range []Runner{local, remoteTo(t, server.URL)} {
		_, err := runner.Start(t.Context(), Spec{})
		require.ErrorContains(t, err, "/no/such/pi")
	}
	entries, err := os.ReadDir(local.Root)
	require.NoError(t, err)
	assert.Empty(t, entries)
}

func TestAKillEndsAPiThatNeverReads(t *testing.T) {
	t.Parallel()
	local := fakePi(t, "#!/bin/sh\necho \"pid $$\"\nexec sleep 300\n")
	_, server := serveWorker(t, local, 1)
	c := startConversation(t, remoteTo(t, server.URL), Spec{})
	written := make(chan error, 1)
	go func() {
		n, err := c.Stdin().Write(make([]byte, 1<<20))
		if n == 1<<20 {
			err = nil
		}
		written <- err
	}()
	select {
	case <-written:
		t.Fatal("a write Pi never read was reported as delivered")
	case <-time.After(200 * time.Millisecond):
	}
	c.Kill()
	c.Wait()
	require.Error(t, <-written, "the core learns the write was cut short")
	n, err := c.Stdin().Write([]byte("late\n"))
	require.Error(t, err)
	assert.Zero(t, n)
	require.NoError(t, c.Release())
	assertGone(t, c.pid, local.Root)
}

// The connection is the lease: a core that disappears takes its sessions along.
func TestLosingTheConnectionEndsBothSides(t *testing.T) {
	t.Parallel()
	local := fakePi(t, echoPi)
	_, server := serveWorker(t, local, 1)
	c := startConversation(t, remoteTo(t, server.URL), Spec{})
	_ = c.Process.(*remoteProcess).link.conn.Close()
	c.Wait()
	_, err := c.output.ReadString('\n')
	require.ErrorIs(t, err, io.EOF)
	_, err = c.History(t.Context(), 0)
	require.Error(t, err)
	assertGone(t, c.pid, local.Root)
}

func TestSessionsSpreadOverWorkersAndAFullPoolRefuses(t *testing.T) {
	t.Parallel()
	// Two workers behind one name, as a multi-address DNS answer presents them.
	port := ""
	var roots []Local
	for _, host := range []string{"127.0.0.1", "127.0.0.2"} {
		listener, err := net.Listen("tcp", net.JoinHostPort(host, port))
		if err != nil {
			t.Skipf("a second loopback address is unavailable: %v", err)
		}
		_, port, _ = net.SplitHostPort(listener.Addr().String())
		local := fakePi(t, echoPi)
		roots = append(roots, local)
		server := &http.Server{Handler: NewWorker(local, testToken, 1), ReadHeaderTimeout: time.Second}
		go func() { _ = server.Serve(listener) }()
		t.Cleanup(func() { _ = server.Close() })
	}
	remote := remoteTo(t, "http://workers.test:"+port)
	remote.lookup = func(context.Context, string) ([]string, error) { return []string{"127.0.0.1", "127.0.0.2"}, nil }

	first := startConversation(t, remote, Spec{})
	second := startConversation(t, remote, Spec{})
	assert.Equal(t, "echo one", first.ask("one"))
	assert.Equal(t, "echo two", second.ask("two"))
	for _, local := range roots {
		entries, err := os.ReadDir(local.Root)
		require.NoError(t, err)
		assert.Len(t, entries, 1, "each worker runs one session")
	}
	_, err := remote.Start(t.Context(), Spec{})
	require.ErrorIs(t, err, ErrBusy)

	first.Kill()
	first.Wait()
	require.NoError(t, first.Release())
	require.Eventually(t, func() bool {
		third, err := remote.Start(t.Context(), Spec{})
		if err != nil {
			return false
		}
		third.Kill()
		go func() { _, _ = io.Copy(io.Discard, third.Stdout()) }()
		third.Wait()
		return third.Release() == nil
	}, 5*time.Second, 10*time.Millisecond, "an ended session returns its place")
}

func TestDrainingWaitsForSessionsThenEndsThem(t *testing.T) {
	t.Parallel()
	local := fakePi(t, echoPi)
	worker, server := serveWorker(t, local, 2)
	remote := remoteTo(t, server.URL)
	finishing, lingering := startConversation(t, remote, Spec{}), startConversation(t, remote, Spec{})

	deadline, expire := context.WithCancel(t.Context())
	defer expire()
	drained := make(chan struct{})
	go func() { worker.Drain(deadline); close(drained) }()
	for _, c := range []*conversation{finishing, lingering} {
		select {
		case <-c.Draining():
		case <-time.After(5 * time.Second):
			t.Fatal("the core was not told")
		}
		assert.Equal(t, "echo still here", c.ask("still here"), "a running turn continues")
	}
	_, err := remote.Start(t.Context(), Spec{})
	require.ErrorIs(t, err, ErrBusy)

	finishing.Kill()
	finishing.Wait()
	require.NoError(t, finishing.Release())
	assert.Equal(t, "echo last", lingering.ask("last"))
	expire()
	<-drained
	lingering.Wait()
	assertGone(t, lingering.pid, local.Root)
}

func TestWorkerRefusesStrangers(t *testing.T) {
	t.Parallel()
	_, server := serveWorker(t, fakePi(t, echoPi), 1)
	stranger, err := NewRemote(server.URL, "wrong")
	require.NoError(t, err)
	_, err = stranger.Start(t.Context(), Spec{})
	require.ErrorContains(t, err, "401")

	for _, address := range []string{"", "worker:8092", "ftp://worker", "http://worker/path"} {
		_, err := NewRemote(address, testToken)
		require.Error(t, err, address)
	}
	_, err = NewRemote(server.URL, "")
	require.Error(t, err)
}

// slowConn delivers what it reads at a trickle, like a congested network.
type slowConn struct{ net.Conn }

func (c slowConn) Read(b []byte) (int, error) {
	time.Sleep(10 * time.Millisecond)
	return c.Conn.Read(b[:min(len(b), 32<<10)])
}

// Closing a chat must not cost it the turn that is being saved, even when that
// takes longer than a kill may go unanswered.
func TestAKillLeavesALastHistoryReadToFinish(t *testing.T) {
	t.Parallel()
	_, server := serveWorker(t, fakePi(t, echoPi), 1)
	remote := remoteTo(t, server.URL)
	link, err := remote.connect(t.Context(), "127.0.0.1")
	require.NoError(t, err)
	link.conn, link.reader = slowConn{link.conn}, bufio.NewReader(slowConn{link.conn})
	history := strings.Repeat("{\"turn\":1}\n", 2_500_000) // about 27 MB, 8 seconds
	process, err := start(t.Context(), link, Spec{History: history})
	require.NoError(t, err)
	t.Cleanup(func() { _ = process.Release() })

	read := make(chan string, 1)
	go func() {
		got, err := process.History(t.Context(), int64(len(history)))
		assert.NoError(t, err)
		read <- got
	}()
	time.Sleep(100 * time.Millisecond)
	killed := time.Now()
	process.Kill()
	process.Wait()
	got := <-read
	assert.Greater(t, time.Since(killed), killGrace, "the read must outlast the grace period to prove anything")
	assert.Equal(t, len(history), len(got))
}

// The core reads output on the goroutine that may also answer Pi.
func TestAWriteFromTheOutputReaderCannotDeadlock(t *testing.T) {
	t.Parallel()
	local := fakePi(t, "#!/bin/sh\necho \"pid $$\"\nhead -c 8000000 /dev/zero | tr '\\0' x\necho\nread -r line\necho \"got $line\"\n")
	_, server := serveWorker(t, local, 1)
	c := startConversation(t, remoteTo(t, server.URL), Spec{})
	assert.Equal(t, "got answer", func() string {
		_, err := io.WriteString(c.Stdin(), "answer\n") // before reading the flood
		require.NoError(t, err)
		_ = c.line()
		return c.line()
	}())
}

func TestAnExpiredDrainEndsConnectionsWithoutARunningPi(t *testing.T) {
	t.Parallel()
	worker, server := serveWorker(t, fakePi(t, echoPi), 2)
	remote := remoteTo(t, server.URL)
	silent, err := remote.connect(t.Context(), "127.0.0.1") // never sends a Spec
	require.NoError(t, err)
	defer silent.close()
	exited := startConversation(t, remote, Spec{})
	exited.Kill()
	exited.Wait() // but not released

	expired, cancel := context.WithCancel(t.Context())
	cancel()
	done := make(chan struct{})
	go func() { worker.Drain(expired); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("draining outlived its deadline")
	}
}

func TestHTTPSWorkersAndCancelledHandshakes(t *testing.T) {
	t.Parallel()
	server := httptest.NewTLSServer(NewWorker(fakePi(t, echoPi), testToken, 1))
	t.Cleanup(server.Close)
	remote := remoteTo(t, server.URL)
	_, err := remote.Start(t.Context(), Spec{})
	require.ErrorContains(t, err, "certificate", "an untrusted worker is refused")
	for i := range 50 {
		ctx, cancel := context.WithTimeout(t.Context(), time.Duration(i)*50*time.Microsecond)
		_, err := remote.Start(ctx, Spec{})
		cancel()
		require.Error(t, err)
	}

	remote.roots = x509.NewCertPool()
	remote.roots.AddCert(server.Certificate())
	c := startConversation(t, remote, Spec{})
	assert.Equal(t, "echo hello", c.ask("hello"))
}
