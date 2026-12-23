# social-media-mcp

An MCP server that lets an agent use social media through **exactly one profile**. Today it supports the [Threads API](https://developers.facebook.com/documentation/threads). Instagram, Facebook and X are planned, but nothing has been built for them yet.

- A profile is one env file, chosen when the server starts. It may hold accounts on several platforms, and only the platforms filled in there offer tools.
- Several agents can use different profiles by each starting their own server. No tool can choose, switch or list profiles.
- Writing tools only preview, unless they are called again with the matching `preview_id`.
- A lost answer from the platform does not lead to a second post. Repeating the same call finds out what happened.
- Runs on Node.js 24.12 or newer, or in Docker. The automated tests pass on macOS, Linux and Windows, but real use so far was only on macOS.

This is an unofficial, independent project. It is not affiliated with, made by or endorsed by Meta. You need your own Meta app.

## Tools

Every tool name starts with its platform.

| Tool | What it does |
|---|---|
| `threads_get_profile` | Profile and token expiry |
| `threads_get_posts`, `threads_get_post` | The account's own posts |
| `threads_get_replies` | Replies under one of its posts, or those waiting for approval |
| `threads_get_my_replies` | Replies the account wrote |
| `threads_get_publishing_limits` | Posts, replies and deletions used in 24 hours, and the totals |
| `threads_get_post_insights`, `threads_get_account_insights` | Metrics |
| `threads_get_trending_topics` | Trending topics for BR, JP, TW, US or VN |
| `threads_publish_post` | Publish a post or a thread of up to 12 parts. Can quote one of the account's own posts |
| `threads_reply_to_post` | Reply under one of the account's own main posts |
| `threads_manage_reply` | Hide, unhide, approve or ignore a reply under one of its main posts |
| `threads_delete_post` | Permanently delete one of the account's own posts or replies |

Lists return `has_more` and a `cursor` for the next page. If Threads does not link to a next page, the server looks for one more item, which takes an extra request. A `cursor` works only with the same other arguments.

## Setup

For Threads, each account needs the first two steps.

### 1. Create a Meta app

1. In the [App Dashboard](https://developers.facebook.com/apps), create an app with the [Threads use case](https://developers.facebook.com/documentation/threads/get-started/create-an-app).
2. Add the permissions `threads_basic`, `threads_content_publish`, `threads_manage_insights`, `threads_manage_replies` and `threads_read_replies`. Add `threads_delete` only if the account should be able to use `threads_delete_post`. Everything else works without it.
3. In the use case settings, note the **Threads app ID** and **Threads app secret**. They differ from the Meta app ID and secret.
4. Under **App roles > Roles**, choose **Add People > Threads Tester** and add each Threads account you will use.
5. Signed in as that account on Threads, accept the invitation under **Settings > Account > Website permissions**.

An app that only serves its own testers needs no App Review for these permissions. One app can serve several accounts.

### 2. Get an access token

Meta documents the [Graph API Explorer](https://developers.facebook.com/tools/explorer/) as a way to generate tokens while testing.

1. Select your app, and select the Threads host (`graph.threads.net`) instead of `graph.facebook.com`.
2. Add the permissions listed above and choose **Generate Threads Access Token**. Approve it as the account this token is for.
3. Request `me?fields=id,username`. Check the username, and note the `id`.

Labels in Meta's tool can change. The token may be valid for only one hour. In that case start the server or run `check` within the hour, and it is exchanged for a 60-day token automatically.

### 3. Write one env file per profile

```sh
npm ci
cp .env.example .env.alice
chmod 600 .env.alice     # macOS and Linux
```

Set `PROFILE_NAME` to a name for this file. It is only used on your computer and need not match any account. Then fill in the section of each platform it should use. To leave a platform out, empty all its fields. A platform that is only partly filled in stops the server, which then names the missing fields. So does a file without any platform.

Write plain `KEY=VALUE` lines without quotes, since Docker would keep the quotes. Then check it:

```sh
node src/main.ts check --env .env.alice
```

This shows the profile and, for each platform, the account, token expiry and permissions, and never the token itself.

### 4. Add the server to your agents

Give each agent the entry of its own profile, in its own configuration. For clients that use JSON:

```json
{
  "mcpServers": {
    "social-alice": {
      "command": "node",
      "args": ["/path/to/social-media-mcp/src/main.ts", "--env", "/path/to/.env.alice"]
    }
  }
}
```

The second agent gets the same entry with `social-bob` and `.env.bob`. In Codex's `config.toml`:

```toml
[mcp_servers.social-bob]
command = "node"
args = ["/path/to/social-media-mcp/src/main.ts", "--env", "/path/to/.env.bob"]
tool_timeout_sec = 400
```

Use absolute paths. If the client does not find `node`, give its full path too. An agent that has both entries can use both profiles, so configure only the one it should have.

Publishing media can take several minutes, so allow long tool calls if your client has such a setting. If the client gives up earlier, the server still finishes while it is running, and repeating the call reports the result.

## Settings

| Variable | Meaning |
|---|---|
| `PROFILE_NAME` | Required. Name of this settings file, not of an account on a platform. Lower-case letters, digits, dots, `-` and `_`. The server is called `social-<profile>`, with dots as `-` |
| `THREADS_USER_ID` | Required for Threads. The numeric ID from `me`. A token of any other user is refused |
| `THREADS_APP_ID`, `THREADS_APP_SECRET` | Required for Threads. The Threads app ID and secret |
| `THREADS_ACCESS_TOKEN` | Required for Threads. The user access token |
| `THREADS_DAILY_REPLY_LIMIT` | Optional. Most `threads_reply_to_post` calls per day |
| `THREADS_TIME_ZONE` | Optional. Decides when that day starts, for example `Europe/Paris`. Default UTC |

`--env` is required. There is no default profile, and the server does not look for a `.env` file. If one of these variables is already set in the process environment with a different value, the server refuses to start.

## State and token renewal

State is kept in `data/<profile>/<platform>/`, for example `data/alice/threads/`, next to the env file, or under the folder given with `--data`. It holds the renewed token and a record of what was published. The env file is never changed.

- The server renews the token during normal use, 45 days after it was issued or 15 days before it expires.
- An account that may stay unused for weeks should have a scheduled `node src/main.ts renew --env .env.alice`, for example daily. It does nothing until renewal is due.
- If the answer to a renewal is lost, it is not sent again. The current token stays in use, and `threads_get_profile` and `check` show a warning. Put a new token in the env file before the old one expires.
- A new token in the env file replaces the stored one at the next start. Restart every server that uses the account.
- Meta's permission grant lasts 90 days. Renewal extends it only for public profiles. A private profile must grant access again.

Several servers may share one profile on the same computer. They use file locks, which the operating system releases if a process dies. **The locks are not reliable on network drives, or between a container and its host through a bind mount**, especially with Docker Desktop. There, run one server per profile. Containers on the same host that share a named volume are fine.

## Publishing

1. Call `threads_publish_post` or `threads_reply_to_post` without `mode`. Nothing is sent. The result shows the profile, the account's username, the full request and a `preview_id`.
2. Repeat the same arguments with `mode: "execute"` and that `preview_id`.

The `preview_id` covers the account and every argument, so it does not work for changed text or another account. It shows that the call matches a preview. It does **not** show that a person approved it.

| Result | Meaning |
|---|---|
| `completed: true` | Published. `confirmed_ids` lists every part |
| `PUBLISH_FAILED` | Nothing was published. It can be tried again |
| `PARTIALLY_PUBLISHED` | Repeat the same call to continue with the missing parts |
| `PUBLISH_UNCERTAIN` | The answer was lost. Repeat the same call to find out and finish |
| `DUPLICATE_ALREADY_PUBLISHED` | The same opening was sent to the same target in the last 30 days |

Text may have 500 characters. Like Threads, the server counts each emoji as its number of UTF-8 bytes. Media must be at a public HTTPS address without a query string. Links to Threads posts are refused, because Threads turns them into quotes.

To quote, give a part of `threads_publish_post` a `quote_post_id`. Only the account's own posts and replies can be quoted. The preview shows the quoted post under `quoted_posts`.

## Managing replies

`threads_manage_reply` takes the `post_id` of a main post, the `reply_id` and an `action`, and works in the same two steps. The preview shows the reply and its current status.

- `hide` and `unhide` work on replies directly under the post. Threads applies them to everything under that reply too. An account cannot hide its own replies.
- `approve` and `ignore` are for replies waiting for approval, under a post published with `enable_reply_approvals`. Find them with `threads_get_replies`, `scope: "pending_replies"` and, if wanted, `approval_status`. An ignored reply can still be approved.

Every change needs a new preview, so an old one cannot undo a newer change. After `MANAGE_UNCERTAIN`, repeat the same call: the server reads the status and sends the request again only if it is needed. This tool needs `threads_read_replies` and `threads_manage_replies`.

## Deleting

`threads_delete_post` takes a `post_id` and works in the same two steps. The preview shows the text, type, time and link of what would be deleted. **Deleting is permanent.** Reposts and other people's posts are refused. Threads allows 100 deletions in 24 hours.

| Result | Meaning |
|---|---|
| `completed: true` | Deleted. With `already_deleted: true` it was gone before this call, and nothing was sent |
| `DELETE_FAILED` | Threads refused, and the item is still there. It can be tried again |
| `DELETE_UNCERTAIN` | The answer was lost. Repeat the same call to find out |

Threads gives the same error for a deleted item and for one the token may not see. After a lost answer, the server therefore also checks that the account's own list of posts or replies no longer shows the item. For replies this needs `threads_read_replies`. If the server cannot be sure, it says so, and you can look in the Threads app.

The 30-day duplicate rule still applies after a deletion: the same opening cannot be published again to the same target until the 30 days are over.

## Docker

```sh
docker build -t social-media-mcp .
docker run --rm -i --init --env-file .env.alice -v social-media-mcp-data:/data social-media-mcp check
```

Client configuration:

```json
{
  "command": "docker",
  "args": ["run", "--rm", "-i", "--init", "--env-file", "/path/to/.env.alice", "-v", "social-media-mcp-data:/data", "social-media-mcp"]
}
```

Always name a volume for `/data`. Without it, renewed tokens and publishing records are lost with the container. The image runs as a non-root user and takes its settings from the container's environment. `--env-from-process` turns that on, and is meant for containers only.

## What was tested

The automated tests use an imitation of Threads and cover every tool. In December 2026, these were also tried on the real Threads, on macOS with one account and few posts:

| Tried on the real Threads | Result |
|---|---|
| Check, profile, posts, replies, own replies, limits, post and account metrics, trending topics | Works |
| Paging forward and back | Works, with lists of 2 items |
| Text post, image with alt text and topic tag, link preview, two-part thread | Works |
| Reply to a post and to a reply, quote of an own post | Works |
| Refusing duplicates | Works |
| Deleting posts and replies | Works |
| Listing pending and ignored replies | The request works, but there were none to list |
| Hiding a reply | Threads refused, because it was the account's own reply |

Not yet tried on the real Threads:

- a successful hide, unhide, approve or ignore, which needs a reply from someone else
- video, carousels, GIFs, polls, text attachments, spoilers, ghost posts and country limits
- refusing to quote someone else's post, since only the tests cover that
- recovery after a lost answer, and token renewal
- long lists and high usage

On Linux and Windows, only the automated tests were run. On Windows, the test for file permissions is skipped, because the server cannot check them there. The Docker image was built on Linux, starts, and refuses to run without settings, but was not used with a real account.

## Security

**Tokens are stored as plain text** in the env file and in the state folder. Anyone who can read them can post as the account. On macOS and Linux, the server creates state that only you can read, and refuses to start if other users can read the env file or state. On Windows it cannot check this. Keep the files inside your user folder, whose permissions protect them. Keep them out of synced and shared folders.

Values passed with `docker run --env-file` can be read with `docker inspect` by anyone who controls Docker.

The server cannot protect against:

- an agent with shell access that reads an env file or starts a server for another profile,
- an agent that previews and publishes something you would not have approved,
- instructions hidden in posts and replies that the agent reads,
- posts made by hand or by other tools, which its duplicate check does not see.

If a token leaks, remove the app under **Website permissions** in the account's Threads settings. If the app secret leaks, reset it in the App Dashboard.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run check:package
```

Tests use an in-memory Threads and never contact the real one. Node.js runs the TypeScript source directly. `dist/` is only needed for an npm package.

## License

MIT
