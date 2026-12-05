package aitransport

import (
	"testing"
	"time"
)

func TestChunkBatcherFlushWaitsForTimerEmission(t *testing.T) {
	emitting := make(chan struct{})
	release := make(chan struct{})
	batcher := newAIChunkBatcher("slow-emitter", func(string, any) {
		close(emitting)
		<-release
	})
	batcher.add(EventChunk, "last chunk")
	select {
	case <-emitting:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("定时器没有开始投递增量")
	}

	flushing := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		close(flushing)
		batcher.flushNow()
		close(finished)
	}()
	<-flushing
	select {
	case <-finished:
		close(release)
		t.Fatal("可以在最后一批增量投递完成前发出终态")
	case <-time.After(50 * time.Millisecond):
		close(release)
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("增量已投递，终态仍无法继续")
	}
}
