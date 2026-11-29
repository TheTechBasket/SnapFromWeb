# Contributing to SnapFromWeb

Thank you for your interest in contributing to SnapFromWeb! We welcome contributions from everyone.

## Getting Started

### Prerequisites

-   Node.js 20+ (LTS recommended)
-   pnpm (package manager)

### Installation

1.  **Clone the repository:**

    ```bash
    git clone https://github.com/Amitind/SnapFromWeb.git
    cd SnapFromWeb
    ```

2.  **Install dependencies and the browser:**

    ```bash
    pnpm install
    pnpm exec patchright install chromium
    ```

3.  **Start the development server:**

    ```bash
    pnpm run dev
    ```

    The app should now be running at `http://localhost:4321`.

    Copy `.env.example` to `.env` first if you want to change browser, API limit or
    storage settings. Set `ALLOW_PRIVATE_HOSTS=true` in `.env` to screenshot local
    sites (it defaults to `false`).

## Development Workflow

1.  **Fork the repository** and clone it locally.
2.  **Create a new branch** for your feature or bug fix:
    ```bash
    git checkout -b feature/amazing-feature
    ```
3.  **Make your changes**. Ensure you follow the project's code style.
4.  **Run the checks** (all must pass):

    ```bash
    pnpm verify          # check + test + build
    pnpm format:check    # prettier (run `pnpm format` to fix)
    ```

    Individually: `pnpm check` (astro check), `pnpm test` (vitest),
    `pnpm test:coverage` (vitest with coverage thresholds), `pnpm build`.
5.  **Commit your changes** with descriptive commit messages:
    ```bash
    git commit -m "feat: Add amazing feature"
    ```
6.  **Push to your fork**:
    ```bash
    git push origin feature/amazing-feature
    ```
7.  **Open a Pull Request** on the main repository.

CI runs the same format check, `check`, `test` and `build` steps, plus a Docker
build and smoke test (all-in-one and sidecar), so a green local run is a good
predictor.

## Project Structure

-   `src/`: Source code for the application.
    -   `pages/`: Astro pages and API routes (`api/screenshot.ts` — POST and GET,
        `api/gallery.ts`, `api/health.ts`, `api/ready.ts`, `api/metrics.ts`).
    -   `components/`: Reusable React and Astro components.
    -   `layouts/`: Page layouts.
    -   `lib/`: Server logic — `config.ts` (env), `url-guard.ts` (SSRF rules),
        `cluster.ts` (browser pool), `screenshot-options.ts` (request options),
        `storage.ts`, `thumbnails.ts`, `gallery-index.ts`, `cleanup.ts`,
        `rate-limit.ts`, `http.ts` (error codes), `metrics.ts`, `lifecycle.ts`,
        `startup.ts`, `icon-markup.ts`.
    -   `middleware.ts`: Security headers, request metrics and draining for every
        response.
-   `tests/`: Unit tests (Vitest).
-   `docs/`: Deployment notes (`docs/docker.md`), benchmarks and ADRs
    (`docs/adr/`).
-   `.devcontainer/`: Dev container that installs pnpm deps and Chromium for you.
-   `public/`: Static assets.

## Code Style

-   TypeScript strict mode; run `pnpm check` before pushing.
-   Prettier is configured (`.prettierrc.json`); run `pnpm format` before pushing.
    Markdown is intentionally excluded — the docs are hand-wrapped.
-   Match the naming of the file you are editing.
-   Keep server-side logic in `src/lib/` and keep it testable (pure functions,
    injectable options) rather than embedding it in route handlers.
-   New environment variables must be added to `src/lib/config.ts`, `.env.example`
    and the README table.
-   Icons are [Hugeicons](https://hugeicons.com): import the data from
    `@hugeicons/core-free-icons` and render it with
    `<HugeiconsIcon icon={Camera01Icon} size={16} />` from `@hugeicons/react`.
    Look names up on
    [allsvgicons.com/pack/hugeicons](https://allsvgicons.com/pack/hugeicons/) —
    they are the same kebab-case names (`camera-01` → `Camera01Icon`). For code
    that builds HTML strings, use `iconMarkup()` from `src/lib/icon-markup.ts`
    instead of hand-writing `<svg>`.

## Tests

-   Put tests in `tests/` as `*.test.ts`. Run them with `pnpm test` (or
    `pnpm test:watch`).
-   Prefer testing pure helpers (`url-guard`, `storage`, `gallery-index`,
    `cleanup`, `rate-limit`) and API behaviour with the browser mocked. Tests must
    not require a real browser or network access.

## Reporting Issues

If you find a bug or have a feature request, please open an issue using the provided templates.

For security problems, do **not** open a public issue — follow
[SECURITY.md](./SECURITY.md) instead.

Thank you for contributing!
