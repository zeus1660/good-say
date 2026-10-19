# @goodsay/ui

Reusable React UI primitives and shared styles for GoodSay apps.

## Included

- Shared form, notice, panel, and settings-row CSS classes.
- `ToastProvider` and `useToast`.
- `ConfirmModal`.
- `MeetingMetaModal`.

The package has no Tailwind dependency. Component styles use namespaced `gs-ui-*` classes and CSS custom properties, so a consuming app can override the palette without adopting the GoodSay Tailwind config.

## Use in this repository

The root app consumes this package as a workspace package. Import the stylesheet once near the app entry point:

```ts
import '@goodsay/ui/styles.css';
```

Then import the React primitives:

```tsx
import { ConfirmModal, ToastProvider, useToast } from '@goodsay/ui';
```

To create a distributable archive for another app, run these commands from the repository root:

```sh
npm run build --workspace @goodsay/ui
npm pack --workspace @goodsay/ui
```

Install the generated `.tgz` in the other app, which must provide React 18 or 19, then import `@goodsay/ui/styles.css` once.

## Build

`npm run build` emits ESM and TypeScript declarations into `dist/`. The root app builds the package before Vite starts or produces a release bundle. `dist/` is generated output and is not committed.
