# trek-plugins

Our own plugin registry for [TREK](https://github.com/liketrek/TREK). A TREK instance pointed at this
repository lists our plugins on **Admin → Plugins → Discover**, installs them with one click and shows an
**Update** button when a new version is released.

| Plugin | Repository |
|---|---|
| Wikipedia Enrich | [Saxbeck/WikipediaEnrich](https://github.com/Saxbeck/WikipediaEnrich) |

## How it works

TREK reads one file, [`dist/index.json`](./dist/index.json). The **Update registry** workflow rebuilds it
every hour:

1. For each repository in [`plugins.json`](./plugins.json) it looks at the GitHub releases. A release counts
   when its tag is `vX.Y.Z` and a `plugin.zip` is attached.
2. A release it has not seen is added to the plugin's entry in `registry/plugins/<id>.json`, with the zip's
   download address, size and SHA-256 checksum and the commit the tag points at. TREK refuses a zip whose
   checksum differs, so a recorded version is never recomputed.
3. The community plugins of the official registry
   ([liketrek/TREK-Plugins](https://github.com/liketrek/TREK-Plugins)) are copied in, so Discover still shows
   them next to ours. Set `"mirror": null` in `plugins.json` to list only our own.

Nothing in `registry/` or `dist/` is edited by hand.

## Point TREK at this registry

This repository has to be **public**: TREK fetches the index without signing in. The plugin repositories
have to be public for the same reason.

Set this on the TREK server (for Docker, in the container's environment) and restart it:

```bash
TREK_PLUGIN_REGISTRY_URL=https://raw.githubusercontent.com/Saxbeck/trek-plugins/main/dist/index.json
```

Then open **Admin → Plugins → Discover**. The **Rescan** button reloads the registry right away; otherwise
TREK caches it for 30 minutes.

A plugin that was installed earlier by uploading a zip keeps working. When the registry lists a newer
version than the installed one, its row shows the **Update** button like any other plugin.

## Release a new version of a plugin

In the plugin's repository:

1. Raise `version` in `trek-plugin.json` and `package.json`, commit and push.
2. Run **Actions → Release → Run workflow**, or push the tag (`git tag v1.2.3 && git push origin v1.2.3`).
   The workflow tests, packs and publishes `plugin.zip` as a GitHub release.

Here, the next hourly run picks the release up. To skip the wait, run
**Actions → Update registry → Run workflow**. In TREK, press **Rescan**, then **Update**.

## Add another plugin

1. Give its repository a release workflow that attaches `plugin.zip` to a `vX.Y.Z` release. The one in
   [Saxbeck/WikipediaEnrich](https://github.com/Saxbeck/WikipediaEnrich/blob/HEAD/.github/workflows/release.yml)
   can be copied as it is.
2. Add the repository as `owner/name` to `plugins` in [`plugins.json`](./plugins.json) and push. The plugin
   appears once it has a release.

The plugin's id comes from its `trek-plugin.json` and is permanent: the update script stops if a repository
starts publishing a different id.

## Run the update by hand

```bash
node scripts/update.mjs
```

It needs Node 20 or newer and no packages. Set `GITHUB_TOKEN` to avoid GitHub's anonymous rate limit.

## What this registry does not do

Plugins listed here are not reviewed by TREK's maintainers and are not signed. TREK shows them as
**Unsigned**; the checksum still guarantees that the installed files are the ones this registry recorded.
