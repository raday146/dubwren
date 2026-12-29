//! Job slots (§2.3, §4.3): one separation at a time, engine jobs on their own queue with two
//! slots. FIFO: the longest waiter gets the next free slot. Waiting is cancellable.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

pub const SEPARATION_SLOTS: usize = 1;
pub const ENGINE_SLOTS: usize = 2;

struct State {
    free: usize,
    next_ticket: u64,
    /// The ticket allowed to take a slot next.
    serving: u64,
}

pub struct Slots {
    state: Mutex<State>,
    freed: Condvar,
}

/// Held while a job runs; dropping it frees the slot.
pub struct Permit<'a>(&'a Slots);

impl Slots {
    #[must_use]
    pub fn new(slots: usize) -> Self {
        Self {
            state: Mutex::new(State {
                free: slots,
                next_ticket: 0,
                serving: 0,
            }),
            freed: Condvar::new(),
        }
    }

    /// Waits for a slot. `None` when `cancelled` was set while waiting.
    pub fn acquire(&self, cancelled: &AtomicBool) -> Option<Permit<'_>> {
        let mut state = self.state.lock().unwrap();
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        loop {
            if cancelled.load(Ordering::SeqCst) {
                // Hand the turn on so the queue behind us does not stall.
                if state.serving == ticket {
                    state.serving += 1;
                    self.freed.notify_all();
                } else {
                    return self.forfeit_later(state, ticket);
                }
                return None;
            }
            if state.serving == ticket && state.free > 0 {
                state.free -= 1;
                state.serving += 1;
                self.freed.notify_all();
                return Some(Permit(self));
            }
            state = self
                .freed
                .wait_timeout(state, Duration::from_millis(20))
                .unwrap()
                .0;
        }
    }

    /// A cancelled waiter that is not at the head still owns a ticket; wait for its turn only
    /// to skip it, so later tickets are not blocked forever.
    fn forfeit_later(
        &self,
        mut state: std::sync::MutexGuard<'_, State>,
        ticket: u64,
    ) -> Option<Permit<'_>> {
        while state.serving != ticket {
            state = self
                .freed
                .wait_timeout(state, Duration::from_millis(20))
                .unwrap()
                .0;
        }
        state.serving += 1;
        self.freed.notify_all();
        None
    }

    /// Runs `job` in a slot (engine jobs: analysis, peaks, renders).
    pub fn run<T>(&self, job: impl FnOnce() -> T) -> T {
        let never = AtomicBool::new(false);
        let _permit = self.acquire(&never);
        job()
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().free += 1;
        self.0.freed.notify_all();
    }
}

/// Both queues, managed as Tauri state.
pub struct Queues {
    pub separation: Slots,
    pub engine: Slots,
}

impl Default for Queues {
    fn default() -> Self {
        Self {
            separation: Slots::new(SEPARATION_SLOTS),
            engine: Slots::new(ENGINE_SLOTS),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;
    use std::sync::{Arc, Mutex as StdMutex};
    use std::thread;
    use std::time::Instant;

    use super::*;

    #[test]
    fn at_most_n_jobs_run_at_once() {
        for slots in [1_usize, 2] {
            let q = Arc::new(Slots::new(slots));
            let running = Arc::new(AtomicUsize::new(0));
            let peak = Arc::new(AtomicUsize::new(0));
            let handles: Vec<_> = (0..6)
                .map(|_| {
                    let (q, running, peak) = (q.clone(), running.clone(), peak.clone());
                    thread::spawn(move || {
                        q.run(|| {
                            let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(now, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(30));
                            running.fetch_sub(1, Ordering::SeqCst);
                        });
                    })
                })
                .collect();
            handles.into_iter().for_each(|h| h.join().unwrap());
            assert_eq!(peak.load(Ordering::SeqCst), slots);
        }
    }

    #[test]
    fn waiters_are_served_in_arrival_order() {
        let q = Arc::new(Slots::new(1));
        let order = Arc::new(StdMutex::new(Vec::new()));
        let never = AtomicBool::new(false);
        let first = q.acquire(&never).unwrap();
        let handles: Vec<_> = (0..3)
            .map(|i| {
                let (q, order) = (q.clone(), order.clone());
                let h = thread::spawn(move || {
                    q.run(|| order.lock().unwrap().push(i));
                });
                thread::sleep(Duration::from_millis(60)); // arrive one after another
                h
            })
            .collect();
        drop(first);
        handles.into_iter().for_each(|h| h.join().unwrap());
        assert_eq!(*order.lock().unwrap(), vec![0, 1, 2]);
    }

    #[test]
    fn a_cancelled_waiter_leaves_without_blocking_the_rest() {
        let q = Arc::new(Slots::new(1));
        let never = AtomicBool::new(false);
        let first = q.acquire(&never).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let (q2, c2) = (q.clone(), cancel.clone());
        let doomed = thread::spawn(move || q2.acquire(&c2).is_some());
        thread::sleep(Duration::from_millis(60));
        let q3 = q.clone();
        let after = thread::spawn(move || q3.run(|| true));
        thread::sleep(Duration::from_millis(60));
        cancel.store(true, Ordering::SeqCst);
        let started = Instant::now();
        assert!(!doomed.join().unwrap());
        drop(first);
        assert!(after.join().unwrap());
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
