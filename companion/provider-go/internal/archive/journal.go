package archive

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

var ErrClosed = errors.New("voice journal closed")

// Journal serializes private transcript writes and related work outside the
// Codex reader. The lifetime flock is held until all submitted work completes.
type Journal struct {
	cfg      Config
	identity string
	mu       sync.Mutex
	ready    *sync.Cond
	tasks    []func()
	closing  bool
	disabled bool
	size     int64
	failure  error
	done     chan struct{}
	stream   *os.File // accessed only by the worker
	now      func() time.Time
}

func NewJournal(cfg Config, identity string) *Journal {
	j := &Journal{cfg: cfg, identity: identity, done: make(chan struct{}), now: time.Now}
	j.ready = sync.NewCond(&j.mu)
	go j.run()
	return j
}

// Append accepts a transcript delta without waiting for disk I/O. It rejects
// additional writes after a size limit or prior journal failure.
func (j *Journal) Append(role, text string) error {
	now := j.now().UTC().Format("2006-01-02T15:04:05.000000-07:00")
	line := []byte(`{"role": ` + pyString(role) + `, "text": ` + pyString(text) + `, "timestamp": ` + pyString(now) + "}\n")
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closing {
		return ErrClosed
	}
	if j.disabled {
		return errors.New("voice journal unavailable")
	}
	if len(line) > 1024*1024 || j.size+int64(len(line)) > j.cfg.limit() {
		j.disabled = true
		j.failure = errors.New("voice journal reached size limit")
		return j.failure
	}
	j.size += int64(len(line))
	j.tasks = append(j.tasks, func() { j.write(line) })
	j.ready.Signal()
	return nil
}

// Submit queues work after all prior journal writes. In particular, submitting
// export here preserves the lease until the definitive archive is published.
func (j *Journal) Submit(fn func()) error {
	if fn == nil {
		return errors.New("nil journal task")
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.closing {
		return ErrClosed
	}
	j.tasks = append(j.tasks, fn)
	j.ready.Signal()
	return nil
}

// Close schedules release after the pending tasks and returns immediately. It
// is safe to invoke from a task submitted to this journal.
func (j *Journal) Close() {
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.closing {
		j.closing = true
		j.ready.Signal()
	}
}

// Wait waits for a preceding Close and reports the first write/close error.
func (j *Journal) Wait() error {
	<-j.done
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.failure
}

func (j *Journal) run() {
	defer close(j.done)
	for {
		j.mu.Lock()
		for len(j.tasks) == 0 && !j.closing {
			j.ready.Wait()
		}
		if len(j.tasks) == 0 && j.closing {
			j.mu.Unlock()
			break
		}
		task := j.tasks[0]
		j.tasks[0] = nil
		j.tasks = j.tasks[1:]
		j.mu.Unlock()
		task()
	}
	if j.stream != nil {
		if err := j.stream.Close(); err != nil {
			j.fail(err)
		}
	}
}

func (j *Journal) fail(err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.disabled = true
	if j.failure == nil {
		j.failure = err
	}
}

func (j *Journal) write(line []byte) {
	if j.stream == nil {
		if !uuidPattern.MatchString(j.identity) {
			j.fail(errors.New("invalid journal identity"))
			return
		}
		directory := filepath.Join(j.cfg.CallsRoot, "sessions")
		temp, err := os.CreateTemp(directory, ".voice-journal-")
		if err != nil {
			j.fail(err)
			return
		}
		name := temp.Name()
		defer os.Remove(name)
		if err = syscall.Flock(int(temp.Fd()), syscall.LOCK_EX); err != nil {
			temp.Close()
			j.fail(err)
			return
		}
		if err = os.Link(name, filepath.Join(directory, j.identity+".live")); err != nil {
			temp.Close()
			j.fail(err)
			return
		}
		j.stream = temp
	}
	n, err := j.stream.Write(line)
	if err == nil && n != len(line) {
		err = errors.New("short journal write")
	}
	if err == nil {
		err = j.stream.Sync()
	}
	if err != nil {
		j.fail(err)
	}
}
