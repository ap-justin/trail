# Slack auto-linking

Trail rewrites bare item keys (like `TRL-12`) in your own Slack messages into clickable links (`<https://<your-trail-host>/issues/TRL-12|TRL-12>`) in place.

## How it works

- `POST /api/slack/events` verifies every request with `X-Slack-Signature` and `X-Slack-Request-Timestamp` (5-minute window).
- Only fresh messages sent by the user who owns `SLACK_USER_TOKEN` (resolved via `auth.test`) are updated; other users' messages, app messages (`bot_id`), and edits (`message_changed`) are ignored.
- Keys inside inline code, fenced code blocks, existing links or mentions (`<...>`), or larger identifiers are left untouched.
- Candidate keys are checked against `SLACK_PRODUCTS` (when set) and verified to exist in Trail's database before `chat.update` rewrites the message with `parse: "none"`.
- When `SLACK_SIGNING_SECRET`, `SLACK_USER_TOKEN`, or `BETTER_AUTH_URL` is unset, the route stays disabled and returns `404`.

## App manifest

Create a Slack app at `https://api.slack.com/apps` (**Create New App → From a manifest**), pick your workspace, and paste this YAML (replacing `<your-trail-host>` with the origin in `BETTER_AUTH_URL`):

```yaml
display_information:
  name: Trail Auto-Link
  description: Links bare Trail item keys in place inside your Slack messages.
oauth_config:
  scopes:
    user:
      - channels:history
      - groups:history
      - im:history
      - mpim:history
      - chat:write
settings:
  event_subscriptions:
    request_url: https://<your-trail-host>/api/slack/events
    user_events:
      - message.channels
      - message.groups
      - message.im
      - message.mpim
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

## Setup

1. Create the app from the manifest above and install it to your workspace (**OAuth & Permissions → Install to Workspace**).
2. Copy the **Signing Secret** (under **Basic Information → App Credentials**) and the **User OAuth Token** (`xoxp-...`, under **OAuth & Permissions**).
3. Set the server environment variables alongside `BETTER_AUTH_URL`:

   ```sh
   fly secrets set -a <app> --stage \
     SLACK_SIGNING_SECRET=<signing-secret> \
     SLACK_USER_TOKEN=<xoxp-user-token> \
     SLACK_PRODUCTS=APP,WEB
   ```

   `SLACK_PRODUCTS` is optional: set a comma-separated list of product keys to restrict auto-linking to those products, or leave it unset to allow every product in Trail.
4. Once the server restarts with those secrets, open **Event Subscriptions** in your Slack app settings and verify `https://<your-trail-host>/api/slack/events` (click **Retry** if Slack showed the URL as unverified during app creation), then save changes.
