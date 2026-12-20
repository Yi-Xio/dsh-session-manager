# Third-party notices

This project copies, adapts or bundles MIT- or ISC-licensed code from the following community projects. The original copyright and license notices are retained below and in the repository `LICENSE`.

## dsh-workspace-organize (v0.5.0)

- Source: https://github.com/GT-610/dsh-workspace-organize
- Copyright (c) 2026 GT610
- License: MIT
- Used for: TypeScript/tsdown/vitest project scaffold; Host route/storage pattern; `sidebar.workspaces` shadow browser structure; `select.ts` session derivations; row rendering/actions; dialogs, styles and locale registration patterns.
- Files derived from it include `src/client/Browser.tsx`, `src/client/select.ts`, `src/client/styles.ts`, `src/client/dialogs.tsx`, `src/client/i18n.ts`, `src/client/groups.ts`, `src/client/drag.ts`, `src/client/menu-bridge.ts`, `src/client/open-in-app.ts`, `src/client/index.tsx`, `src/host/request.ts`, `src/host/storage.ts`, and the original `tsconfig.json`, `tsdown.config.ts`, `vitest.config.ts`, `scripts/`.

## dsh-session-manager (v0.8.1)

- Source: https://github.com/hkkz9522/dsh-session-manager
- Copyright (c) 2026 dsh-session-manager contributors
- License: MIT
- Used for: Host session move/delete implementation. `src/host/session/session-core.js` is extracted from `lib/index.js` (only move/delete/activity/descendant-preview paths); `session-files.js`, `runtime.js`, `session-lifecycle.js`, `projection-cache.js`, `worktree-safety.js` and `zstd-frames.js` under `src/host/session/` are copied/adapted from the same package. Compatibility branches for older DSH releases, unused helper features, old host translations and legacy projection-cache formats were removed for the pinned DSH `0.3.0-rc.3` target.
- Not copied: client UI, annotations store, workspace archive store, preset migration, updater, HTTP server surface.

## dsh-better-workspace (v0.51.4)

- Source: https://github.com/KannaKuron/dsh-better-workspace
- Copyright (c) 2026 KannaKuron
- License: MIT
- Used for: Design reference only (explicit `parentId + order` nested group model, cycle repair, drop-zone semantics, right-click move/create interactions). No source file copied.

## @shellraining/dsh-workspace-folders (v0.1.7)

- Source: https://github.com/shellRaining/dsh-workspace-folders
- License: MIT
- Used for: Design/version-compatibility reference (DSH 0.3.0-rc.3 sidebar shadowing, storage and group concepts). No source file copied.

## Lucide (lucide-react v1.94.0)

- Source: https://github.com/lucide-icons/lucide
- Copyright (c) 2026 Lucide Icons and Contributors
- License: ISC
- Used for: unified-tree group `Package` / `PackageOpen` icons and the idle/blank-session `MessageSquare` icon in `src/client/Browser.tsx`; the Client imports them directly from `lucide-react/icons/package`, `lucide-react/icons/package-open` and `lucide-react/icons/message-square`, so only these three icons (and the minimal shared Lucide React icon runtime) are bundled into the client artifact, with no `lucide-react` runtime module request.
- The used `package`, `package-open` and `message-square` icons are not among the Feather-derived icons listed in the Lucide package LICENSE; the Lucide ISC notice is reproduced below.

### ISC License

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
