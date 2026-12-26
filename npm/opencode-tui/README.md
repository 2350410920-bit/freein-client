# freein-opencode-tui

freein's sponsor card for the opencode TUI: one labelled line above the composer, and a card in
the session sidebar on wide terminals. Freein is free because sponsors pay for it.

## Two opencode plugin contracts, one package

opencode changed the TUI plugin contract between major versions, so this package ships both
entries and picks the one each version asks for:

- **opencode 1.x** (`opencode-ai`, verified on 1.19.6) loads TUI plugins from
  `~/.config/opencode/tui.json` and calls the `tui` export, which places UI with
  `api.slots.register({ slots: { ... } })`.
- **opencode 2.x** (`@opencode/cli`, verified on 2.6.7) takes plugin packages in
  `~/.config/opencode/cli.json` `plugins` and calls the `setup` export, which places UI with
  `api.ui.slot({ append: "session.composer.top", render })`. The slot names are 2.x's own
  (`session.composer.top`, `sidebar.content`, `home.footer`); 1.x's `app_bottom` /
  `sidebar_content` do not exist there.

The default export carries `id`, `tui` and `setup`; each major version calls the one it knows.

## Install

`freein setup` registers this package the right way for the installed opencode. By hand:

```
opencode plugin add freein-opencode-tui@0.2.0     # 2.x
```

On 1.x, add the package's `tui` entry to `~/.config/opencode/tui.json`.

## What it draws

The card is always labelled `Sponsored`, appears only after an ad has been fetched, and reports
an impression once it has really been on screen. The ad comes from `GET /v1/ad?surface=opencode.tui.line`
with a session token minted from a random install id, never an API key.
