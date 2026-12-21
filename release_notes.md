## What's new?

- **Claude Code vs chat.** New **Claude Code Weekly** and **Chat Weekly** buttons show how much of your weekly limit each one used, with the weekly total underneath. The same split Claude shows in its usage breakdown; Cowork is available too via the *Limit* setting.
- **Fable weekly limit.** A **Fable Weekly Limit** button shows the "Weekly · Fable" bar from Claude Code's `/usage` on plans that have it (others show `n/a`).
- **Pick any limit per button.** A *Limit* setting lets any button show 5-hour, weekly (all models), Fable, Sonnet, Opus, or the Claude Code / Chats / Cowork share. Limits your plan doesn't include show `n/a` instead of an error.
- **No more token spend for refreshes.** Usage now comes from the endpoint behind Claude Code's `/usage` screen, instead of sending a 1-token message to Haiku on every refresh. The old method stays as an automatic fallback.
- **Fewer API calls.** Buttons that target the same account share a single request.
- **More precise countdown.** Under 10 hours the reset shows minutes too (`1h40m` instead of `2h`).
- **Clearer keychain error.** If macOS denies Keychain access, the button now says "Allow keychain" instead of "Login Claude".

## Installation

**Requirements:** macOS or Windows 10+, Ulanzi Studio 3.0.11+, and Claude Code CLI signed in (`claude auth login`).

1. Download `com.claude.usage.ulanziPlugin.zip` below
2. Unzip and move the folder into:
   ```
   macOS:   ~/Library/Application Support/Ulanzi/UlanziDeck/Plugins/
   Windows: %APPDATA%\Ulanzi\UlanziDeck\Plugins\
   ```
3. Quit and reopen Ulanzi Studio
4. Drag any button from the **Claude Code** category onto a key

That's it — the button updates every 5 minutes. Click it any time to force a refresh.
