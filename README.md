# social-media-mcp

An MCP server that lets an agent use social media through **exactly one profile**. It works with [Threads](https://developers.facebook.com/documentation/threads) (13 tools) and [Facebook Pages](https://developers.facebook.com/documentation/pages-api/overview) (12 tools). Instagram and X are planned, but nothing has been built for them yet.

**To start:** get the credentials for [Threads](#threads-create-a-meta-app) or [Facebook](#facebook-create-a-meta-app), [write an env file](#write-one-env-file-per-profile), and [add the server to your agent](#add-the-server-to-your-agents).

> **Facebook support is new.** It was tried on only one real Page. See [What was tested](#what-was-tested).
>
> **While your Meta app is in development mode, the public cannot see what it posts to Facebook.** The post succeeds and you can see it yourself. See [Who can see Facebook posts](#who-can-see-facebook-posts).

- A profile is one env file, chosen when the server starts. It may hold accounts on several platforms, and only the platforms filled in there offer tools.
- Several agents can use different profiles by each starting their own server. No tool can choose, switch or list profiles.
- Writing tools only preview, unless they are called again with the matching `preview_id`.
- A lost answer from the platform does not lead to a second post. Repeating the same call finds out what happened.
- If one platform fails, for example because its token expired, the tools of the others keep working.
- Runs on Node.js 24.12 or newer, or in Docker. Real use so far was only on macOS.

This is an unofficial, independent project. It is not affiliated with, made by or endorsed by Meta. You need your own Meta app.

## Tools

Every tool name starts with its platform.

| Tool | What it does |
|---|---|
| `threads_get_profile` | Profile and token expiry |
| `threads_get_posts`, `threads_get_post` | The account's own posts. `threads_get_post` also reads a reply it wrote |
| `threads_get_replies` | Replies under one of its posts, or those waiting for approval |
| `threads_get_my_replies` | Replies the account wrote |
| `threads_get_publishing_limits` | Posts, replies and deletions used in 24 hours, and the totals |
| `threads_get_post_insights`, `threads_get_account_insights` | Metrics |
| `threads_get_trending_topics` | Trending topics for BR, JP, TW, US or VN |
| `threads_publish_post` | Publish a post or a thread of up to 12 parts. Can quote one of the account's own posts |
| `threads_reply_to_post` | Reply to one of the account's own main posts, or to a reply under it |
| `threads_manage_reply` | Hide, unhide, approve or ignore a reply under one of its main posts |
| `threads_delete_post` | Permanently delete one of the account's own posts or replies |

| Tool | What it does |
|---|---|
| `facebook_get_page` | The Page, its followers and the token's end date |
| `facebook_get_posts`, `facebook_get_post` | The Page's own published posts. `facebook_get_post` also reads scheduled ones |
| `facebook_get_scheduled_posts` | Posts that wait for their time |
| `facebook_get_comments` | Comments under one of its posts, with `scope: "conversation"` also the replies to them |
| `facebook_get_page_insights`, `facebook_get_post_insights` | Metrics |
| `facebook_publish_post` | Publish or schedule text, with a link or up to 10 photos |
| `facebook_reply_to_comment` | Reply to a comment, or comment on the Page's own post |
| `facebook_edit_post` | Replace the text of a published or scheduled post |
| `facebook_manage_comment` | Hide, unhide or permanently delete a comment |
| `facebook_delete_post` | Permanently delete a published or scheduled post |

Videos, Reels, Stories, Messenger, ads, groups, events, mentions and other people's Pages are not supported.

Lists return 25 items, or up to 100 with `limit`, and `has_more` with a `cursor` for the next page. If Threads does not link to a next page, the server looks for one more item, which takes an extra request. A `cursor` works only with the same other arguments.

## Setup

First get the credentials of each platform you want, then write the env file.

### Threads: create a Meta app

1. In the [App Dashboard](https://developers.facebook.com/apps), create an app with the [Threads use case](https://developers.facebook.com/documentation/threads/get-started/create-an-app).
2. Add the permissions `threads_basic`, `threads_content_publish`, `threads_manage_insights`, `threads_manage_replies` and `threads_read_replies`. Add `threads_delete` only if the account should be able to use `threads_delete_post`. Everything else works without it.
3. In the use case settings, note the **Threads app ID** and **Threads app secret**. They differ from the Meta app ID and secret.
4. Under **App roles > Roles**, choose **Add People > Threads Tester** and add each Threads account you will use.
5. Signed in as that account on Threads, accept the invitation under **Settings > Account > Website permissions**.

An app that only serves its own testers needs no App Review for these permissions. One app can serve several accounts.

### Threads: get an access token

Meta documents the [Graph API Explorer](https://developers.facebook.com/tools/explorer/) as a way to generate tokens while testing.

1. Select your app, and select the Threads host (`graph.threads.net`) instead of `graph.facebook.com`.
2. Add the permissions listed above and choose **Generate Threads Access Token**. Approve it as the account this token is for.
3. Request `me?fields=id,username`. Check the username, and note the `id`.

Labels in Meta's tool can change. The token may be valid for only one hour. In that case start the server or run `check` within the hour, and it is exchanged for a 60-day token automatically.

### Facebook: create a Meta app

1. In the [App Dashboard](https://developers.facebook.com/apps), [create an app](https://developers.facebook.com/documentation/pages-api/create-an-app) with the use case **Manage everything on your Page**.
2. Add these permissions to the use case:

| Permission | Needed for |
|---|---|
| `pages_show_list` | Getting the Page token |
| `pages_read_engagement` | Every tool |
| `pages_read_user_content` | Reading, answering and managing comments |
| `pages_manage_posts` | Publishing, editing and deleting posts |
| `pages_manage_engagement` | Writing, hiding and deleting comments |
| `read_insights` | Metrics |

3. Under **App settings > Basic**, note the **App ID** and **App secret**. They differ from those of Threads.
4. The person who makes the token needs a role in the app (**App roles > Roles**) and full control of the Page, or at least the tasks for content, comments and insights.

### Facebook: get a Page access token

The server needs the token of the Page, not of a person. A Page token made from a **long-lived** user token has no end date. The user token is needed only for these steps, so do not put it in the env file.

1. In the [Graph API Explorer](https://developers.facebook.com/tools/explorer/), select your app and a user token, add the permissions above and generate the token. When Facebook asks, select only the Page this profile is for. In December 2026, the account's **Business Integrations** settings offered no way to take out a single Page later, only a switch per permission and **Remove**.
   **Do not pick the Page in the dropdown.** With this short-lived user token, that gives a Page token that lasts only hours.
2. Turn it into a long-lived user token, in the browser or in a terminal.
   - **Browser:** paste the user token into the [Access Token Debugger](https://developers.facebook.com/tools/debug/accesstoken/), choose **Debug**, and extend it with the button at the bottom. The result is the long-lived user token. This worked in December 2026, but Meta's documentation does not mention the button.
   - **Terminal:** this is the [documented way](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived). The commands ask for the three values, so that they do not get into your shell history. The new token is the `access_token` in the answer.

```sh
printf 'App ID: ';     read -r  APP_ID
printf 'App secret: '; read -rs APP_SECRET; echo
printf 'User token: '; read -rs USER_TOKEN; echo
printf 'url = "https://graph.facebook.com/v27.0/oauth/access_token?grant_type=fb_exchange_token&client_id=%s&client_secret=%s&fb_exchange_token=%s"\n' \
  "$APP_ID" "$APP_SECRET" "$USER_TOKEN" | curl -sK -
```

3. Paste the long-lived user token into the Explorer's token field. After that, do not generate a token again and do not pick the Page in the dropdown. Request `me/accounts?fields=id,name,access_token`.
4. Find your Page by its name. Take both values from this same entry: its `id` is `FACEBOOK_PAGE_ID`, and its `access_token` is `FACEBOOK_PAGE_ACCESS_TOKEN`.
5. After writing the env file, run `check`. It must show your Page and `expires      no end date`. If it shows a date, the user token was not a long-lived one, so repeat from step 1.

Labels in Meta's tools can change.

### Who can see Facebook posts

New Meta apps start in development mode. Meta [says](https://developers.facebook.com/documentation/development/build-and-test/app-modes) that posts made in this mode "can only be seen by role users", and that they become visible to others once the app is switched to Live. So:

- For tests, development mode is enough, and no App Review is needed for a Page of someone with a role in the app.
- For posts the public should see, the app must be Live (**Publish** in the App Dashboard). For that Meta wants an app icon, a privacy policy URL and data deletion instructions.
- **Switching to Live also makes the earlier test posts visible.** Delete them first.
- Meta's pages disagree on whether a Live app that is used only by people with a role in it needs App Review. The page on [access levels](https://developers.facebook.com/documentation/development/graph-api/overview/access-levels) says Standard Access is enough, which is granted automatically. The [Pages overview](https://developers.facebook.com/documentation/pages-api/overview#app-review) says that all Page permissions need App Review once the app is live. So after switching, run `check` and look at a post while signed out of Facebook.
- Observed once, on 24 December 2026: after an app was switched to Live without App Review, a post made with these tools was visible to a signed-out visitor. The owner of the Page was also the app's admin. This does not guarantee the same for other apps or Pages.

The server cannot see the app's mode, so its results do not tell whether the public can see a post.

### Write one env file per profile

In a clone of this repository:

```sh
npm ci
cp .env.example .env.alice
chmod 600 .env.alice     # macOS and Linux
```

Set `PROFILE_NAME` to a name for this file. It is only used on your computer and need not match any account. Then fill in the section of each platform it should use. To leave a platform out, empty all its fields.

What happens if something in the file is wrong:

| Problem | Effect |
|---|---|
| A setting this server does not know, such as `INSTAGRAM_...` | Ignored, with a warning that names it. A file for a newer version can be used with an older one |
| A platform is partly filled in, has an invalid value, or has a filled-in setting with its prefix that does not exist, such as a misspelled `THREADS_DAILY_REPLY_LIMIT` | Only this platform is turned off. The same goes for a state folder that cannot be used |
| No usable platform is left | The server does not start, and names every problem |
| `PROFILE_NAME` is missing or invalid, a setting appears twice, a line is not `KEY=VALUE`, other users can read the file, or the process environment has a different value for one of the [settings](#settings) | The server does not start |

If a platform is turned off, its tools are missing. The reason is in the server's log and in the instructions the agent gets, so the agent can tell you, and `check` shows it and fails. Correct the file and restart the server.

Write plain `KEY=VALUE` lines without quotes, since Docker would keep the quotes. Then check it:

```sh
node src/main.ts check --env .env.alice
```

This shows the profile and, for each platform, the account, token expiry and permissions, and never the token itself.

### Add the server to your agents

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
| `PROFILE_NAME` | Required. Name of this settings file, not of an account on a platform. Up to 32 lower-case letters, digits, dots, `-` and `_`. The server is called `social-<profile>`, with dots as `-` |
| `THREADS_USER_ID` | Required for Threads. The numeric ID from `me`. A token of any other user is refused |
| `THREADS_APP_ID`, `THREADS_APP_SECRET` | Required for Threads. The Threads app ID and secret |
| `THREADS_ACCESS_TOKEN` | Required for Threads. The user access token |
| `THREADS_DAILY_REPLY_LIMIT` | Optional. Most `threads_reply_to_post` calls per day, from 1 to 9999. No limit if empty |
| `THREADS_TIME_ZONE` | Optional. Decides when that day starts, for example `Europe/Paris`. Default UTC. Scheduled Facebook posts of the same profile are shown in this zone too, or in the computer's zone if it is empty |
| `FACEBOOK_PAGE_ID` | Required for Facebook. The numeric Page ID. A token of a person or another Page is refused |
| `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET` | Required for Facebook. The app that made the token. The secret is used to check the token and to sign requests |
| `FACEBOOK_PAGE_ACCESS_TOKEN` | Required for Facebook. The Page access token |

`--env` is required. There is no default profile, and the server does not look for a `.env` file.

## State and token renewal

State is kept in `data/<profile>/<platform>/`, for example `data/alice/threads/`, next to the env file, or under the folder given with `--data`. It holds a record of what was published and, for Threads, the renewed token. The env file is never changed.

For Threads:

- The server renews the token during normal use, 45 days after it was issued or 15 days before it expires.
- An account that may stay unused for weeks should have a scheduled `node src/main.ts renew --env .env.alice`, for example daily. It does nothing until renewal is due.
- If the answer to a renewal is lost, it is not sent again. The current token stays in use, and `threads_get_profile` and `check` show a warning. Put a new token in the env file before the old one expires.
- A new token in the env file replaces the stored one at the next start. Restart every server that uses the account.
- Meta's permission grant lasts 90 days. Renewal extends it only for public profiles. A private profile must grant access again.

For Facebook, nothing is renewed and the token is never copied into the state folder. A Page token without an end date still stops working when the person who made it changes their password, removes the app or loses their role on the Page, or when Facebook ends their sessions for security reasons. Then the tools return `TOKEN_REJECTED`. Make a new token, put it in the env file and restart.

Meta reports a second date for such a token, about 90 days ahead, which `check` shows as `data access`. After it, an app normally cannot read a person's data until that person authorizes it again. Meta [lists](https://developers.facebook.com/documentation/facebook-login/auth-vs-data) permissions that do not expire, including all six used here, but does not say what the date means for a Page token. The same page says that a permission the app has not used for 90 days may expire. What really happens then has not been seen yet.

Several servers may share one profile on the same computer. They use file locks, which the operating system releases if a process dies. **The locks are not reliable on network drives, or between a container and its host through a bind mount**, especially with Docker Desktop. There, run one server per profile. Containers on the same host that share a named volume are fine.

## Publishing on Threads

1. Call `threads_publish_post` or `threads_reply_to_post` without `mode`. Nothing is sent. The result shows the profile, platform, account, content and target in separate fields, the full request under `scope`, and a `preview_id`.
2. Repeat the same arguments with `mode: "execute"` and that `preview_id`.

The `preview_id` covers the account and every argument, so it does not work for changed text or another account. It shows that the call matches a preview. It does **not** show that a person approved it.

| Result | Meaning |
|---|---|
| `completed: true` | Published. `confirmed_ids` lists every part |
| `PUBLISH_FAILED` | Nothing was published. It can be tried again |
| `PARTIALLY_PUBLISHED` | Repeat the same call to continue with the missing parts |
| `PUBLISH_UNCERTAIN` | The answer was lost. Repeat the same call to find out and finish |
| `DUPLICATE_ALREADY_PUBLISHED` | The same opening was sent to the same target in the last 30 days |

The text of each part may have 500 characters. Like Threads, the server counts each emoji as its number of UTF-8 bytes. Media must be at a public HTTPS address without a query string. Links to `threads.com` and `threads.net` are refused, because Threads turns links to posts into quotes.

To quote, give a part of `threads_publish_post` a `quote_post_id`. Only the account's own posts and replies can be quoted. The preview shows the quoted post under `quoted_posts`.

## Managing replies on Threads

`threads_manage_reply` takes the `post_id` of a main post, the `reply_id` and an `action`, and works in the same two steps. The preview shows the reply and its current status.

- `hide` and `unhide` work on replies directly under the post. Threads applies them to everything under that reply too. An account cannot hide its own replies.
- `approve` and `ignore` are for replies waiting for approval, under a post published with `enable_reply_approvals`. Find them with `threads_get_replies`, `scope: "pending_replies"` and, if wanted, `approval_status`. An ignored reply can still be approved.

Every change needs a new preview, so an old one cannot undo a newer change. After `MANAGE_UNCERTAIN`, repeat the same call: the server reads the status and sends the request again only if it is needed. This tool needs `threads_read_replies` and `threads_manage_replies`.

## Deleting on Threads

`threads_delete_post` takes a `post_id` and works in the same two steps. The preview shows the text, type, time and link of what would be deleted. **Deleting is permanent.** Reposts and other people's posts are refused. Threads allows 100 deletions in 24 hours.

| Result | Meaning |
|---|---|
| `completed: true` | Deleted. With `already_deleted: true` it was gone before this call, and nothing was sent |
| `DELETE_FAILED` | Threads refused, and the item is still there. It can be tried again |
| `DELETE_UNCERTAIN` | The answer was lost. Repeat the same call to find out |

Threads gives the same error for a deleted item and for one the token may not see. After a lost answer, the server therefore also checks that the account's own list of posts or replies no longer shows the item. For replies this needs `threads_read_replies`. If the server cannot be sure, it says so, and you can look in the Threads app.

The 30-day duplicate rule still applies after a deletion: the same opening cannot be published again to the same target until the 30 days are over.

## Writing on Facebook

All five writing tools work in the same two steps: preview, then the same arguments with `mode: "execute"` and the `preview_id`.

**Previews** show the platform, the Page and the content in separate fields, and for something that exists already its ID and current text. Scheduled times are under `schedule`, in UTC and in local time with its offset and zone. A container usually runs in UTC. For posts and comments, `visibility_note` recalls that posts from an app in development mode are not public.

**Publishing.** `facebook_publish_post` takes `text`, a `link_attachment` or up to 10 photos as `media`, and an optional `scheduled_publish_time` in Unix seconds, 10 minutes to 30 days ahead. A link preview and photos cannot be combined. Photos must be at a public HTTPS address without a query string and have at most 10 MB. They are uploaded unpublished and then attached to one post, so a failed call leaves no visible photos. Meta deletes unused ones after about a day. With the first photo post, Facebook also creates its standard album for such photos. It stays, empty, when the post is deleted.

**Lost answers.** The result names are those of Threads, except `PARTIALLY_PUBLISHED`. After `PUBLISH_UNCERTAIN`, repeat the same call. The server then looks through the published and scheduled posts, or the comments. It reports success only if exactly one item matches in text, time and app, photo or scheduled time. Otherwise the call stays uncertain, **nothing is sent again** for 30 days, and `similar_ids` names items worth a look. If you have checked on Facebook that the post is missing, publish it with a changed text.

**Duplicates.** The same content is refused with `DUPLICATE_ALREADY_PUBLISHED` for 30 days, also with another scheduled time and also after a deletion.

**Editing.** The preview shows the current and the new text. If the post was changed since the preview, the call is refused. Meta lets an app edit only posts that were made with it.

**Comments.** `facebook_manage_comment` takes the `post_id`, the `comment_id` and an `action`. A hidden comment stays visible to its author and their friends. The Page's own comments can be deleted, but not hidden.

**Deleting is permanent.** The preview shows the post or comment. After `DELETE_UNCERTAIN` or another `_UNCERTAIN` result, repeat the same call to find out.

**Metrics.** Meta has retired most reach and impression metrics. The tools offer only the ones it still documents, and `unavailable_metrics` names those without data. Page metrics cover at most 90 days per request. Meta's documentation says that a Page needs 100 likes, but a Page without any likes got them too.

**Limits.** Meta allows a Page 4,800 calls per day for each person who engaged with it, so a new test Page can reach the limit quickly. The error is then `RATE_LIMITED`, with `retry_after_minutes` if Meta gives a time. Meta's lists show about 600 posts per year.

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

The automated tests use imitations of Threads and Facebook and cover every tool.

### Threads

In December 2026, these were also tried on the real Threads, on macOS with one account and few posts:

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
- the text of the answered post in the preview of a reply, which is new
- long lists and high usage

### Facebook

In December 2026, these were tried on the real Facebook, on macOS with one Page, a token without an end date and six short-lived posts:

| Tried on the real Facebook | Result |
|---|---|
| Check, Page, posts, scheduled posts, comments, Page and post metrics | Works |
| Paging forward and back | Works, with lists of 1 item |
| Text post, link post, one photo, two photos in order, alt text | Works |
| Scheduling a post with a photo three days ahead | Works |
| Editing a published and a scheduled post | Works |
| Comment on the Page's own post, reply to it, deleting both | Works |
| Deleting published and scheduled posts, including their photos | Works |
| Refusing duplicates | Works |
| A later post, after the app was switched to Live without App Review | [Visible to a signed-out visitor](#who-can-see-facebook-posts) |
| Finding link, photo and scheduled posts after a lost answer, and finding that a post is gone | Works. The loss was simulated in a copy of the state |

Not yet tried on the real Facebook:

- a Live app for a Page whose owner has no role in the app
- hiding and unhiding, which needs a comment from someone else. Facebook marks the Page's own comments as not hideable
- a scheduled post that really goes out, and a scheduled post without a photo
- finding a comment or a plain text post after a lost answer
- high usage, long lists and Pages with many comments
- what happens when the token stops working, or after its `data access` date

### Other systems

The real services were used only from macOS. On Linux and Windows, the automated tests passed for the last version without Facebook. For the version with Facebook, they were run only on macOS when this was written. On Windows, the test for file permissions is skipped, because the server cannot check them there. The Docker image was built and started with invented settings, but never used with a real account.

## Security

**Tokens are stored as plain text** in the env file and in the state folder. Anyone who can read them can post as the account. On macOS and Linux, the server creates state that only you can read, and refuses to start if other users can read the env file. If they can read the state of a platform, it turns that platform off. On Windows it cannot check this. Keep the files inside your user folder, whose permissions protect them. Keep them out of synced and shared folders.

Values passed with `docker run --env-file` can be read with `docker inspect` by anyone who controls Docker.

The server cannot protect against:

- an agent with shell access that reads an env file or starts a server for another profile,
- an agent that previews and publishes something you would not have approved,
- instructions hidden in posts, replies and comments that the agent reads,
- posts made by hand or by other tools, which its duplicate check does not see.

If a Threads token leaks, remove the app under **Website permissions** in the account's Threads settings. If a Facebook Page token leaks, remove the app in the Facebook settings of the person who made it (**Business integrations** or **Apps and websites**). If the app secret leaks, reset it in the App Dashboard.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run check:package
```

The tests never contact the real Threads or Facebook. Node.js runs the TypeScript source directly. `dist/` is only needed for an npm package.

## License

MIT
