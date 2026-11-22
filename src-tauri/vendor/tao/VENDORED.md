# Vendored copy of tao

This folder is a local copy of the `tao` crate, version 0.35.3, from
https://github.com/tauri-apps/tao (Copyright 2014-2021 The winit contributors,
Copyright 2021-2023 Tauri Programme within The Commons Conservancy), used under
the Apache-2.0 license (see LICENSE). It is the window and event loop library
under Tauri.

`src-tauri/Cargo.toml` swaps it in for the crates.io version with a
`[patch.crates-io]` entry.

## Changes from the published 0.35.3

1. `src/platform_impl/windows/event_loop/runner.rs` and
   `src/platform_impl/windows/event_loop.rs`: the event loop's runner is shared
   as an `Arc<EventLoopRunner<T>>` instead of an `Rc<EventLoopRunner<T>>`
   (`EventLoopRunnerShared<T>`, and the one place it is made). Nothing else
   changes: the runner is still only used on the main thread. Only the counting
   of who holds it is now safe from several threads at once.
2. `Cargo.toml`: without the 30 `[[example]]` entries and the dev-dependencies
   (env_logger, image, softbuffer), and the `examples` folder is left out,
   since this copy isn't built on its own.

## Why

Every clone of tao's `EventLoopWindowTarget` holds a clone of the runner.
tauri-runtime-wry keeps one in its `Context` (`DispatcherMainThreadContext`,
marked `Send` and `Sync` by hand), and a `Context` is part of every
`AppHandle`, window handle and webview handle. So each `app.clone()`, each
command that takes an `AppHandle`, and each `emit` (which clones the webview
handles) counts the runner up and down, on whichever thread it runs. An `Rc`
counts without any guard against two threads counting at once, so counts get
lost, mostly in the downward direction. When the counter reaches zero the
runner is freed while hundreds of handles and the event loop itself still use
it.

Found from the crash of 2026-11-21 (dev build 1309, heap corruption two minutes
after a Deep Dive): the snapshot showed the runner's block on the heap's list
of free blocks, with its first word (the counter) still being counted, 427
below the address the heap had put there. Measured in the dev build: the
counter starts near 200; 8 threads cloning and dropping an `AppHandle` 200,000
times each left it 14,643 too low within 145 ms. With the `Arc` the same run
leaves it exact.

It explains what was listed as unexplained before: a heap corruption exit
after two hours idle (build 1219) and the two tao panics at app exit.

## Upstream

Known there since May 2026 and not fixed in any release as of 2026-11-22
(tauri 2.12.7, tauri-runtime-wry 2.12.5 and tao 0.37.3 all still have it):

- https://github.com/tauri-apps/tauri/issues/15408 (open, priority high): the
  issue this is. Other apps report the same crashes there (heap corruption,
  access violations, a crash in the runner at exit), mostly in debug builds,
  and the same measurement (8 threads cloning and dropping handles).
- https://github.com/tauri-apps/tauri/pull/15411 (open, not merged): the fix
  Tauri's maintainers want, in tauri-runtime-wry: the window target stays on
  the main thread.
- https://github.com/tauri-apps/tao/pull/1290 and
  https://github.com/tauri-apps/tao/pull/1334: the same change as here,
  proposed twice and closed without merging, because tao's maintainers see the
  fault in how Tauri uses the type. Other apps ship tao patched this way in
  the meantime.

## Keeping it

- Remove this folder and its `[patch.crates-io]` entry once a Tauri release
  has the fix for tauri issue 15408.
- Until then: the patch only applies while Tauri asks for tao 0.35. After a
  Tauri update that moves to another tao version, cargo warns that the patch
  wasn't used: copy that tao version here again and make change 1 again (two
  lines). Updating Tauri alone does not fix it.
- To see whether a build has the fix: `Cargo.lock` lists tao without a
  `source` line when this copy is in use.
