# Third-Party Notices

The Gugu backend includes code derived from, or copied from, third-party open-source projects. Those portions remain under their original licenses.

## boring-avatars

- Project: https://github.com/boringdesigners/boring-avatars
- Version: 2.0.4
- License: MIT
- Used in: deterministic default avatars for agents; the beam variant is ported into `supabase/functions/_shared/client-shared/agentFace.mjs`.

```
MIT License

Copyright (c) 2021 boringdesigners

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
```

## resvg-wasm

- Package: `@resvg/resvg-wasm` 2.6.2 — https://github.com/thx/resvg-js
- License: Mozilla Public License 2.0 — https://www.mozilla.org/MPL/2.0/
- Used in: `supabase/functions/face/resvg/`, unmodified from the npm release (the wasm module is embedded as base64 in `wasm.ts`). The source code is available from the project above, which also lists the Rust libraries compiled into the module.
