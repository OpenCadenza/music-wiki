// Read branches.json from main and decide what this workflow run builds,
// deploys and synchronizes. Writes GitHub Actions outputs and a readable step
// summary so unregistered branches and pull requests are explicit, never red
// because of the github-pages environment branch policy.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = process.cwd()
const registryRoot = process.env.MAIN_REGISTRY_DIR || root
const branchesFile = process.env.BRANCHES_JSON || resolve(registryRoot, 'branches.json')
const entries = JSON.parse(readFileSync(branchesFile, 'utf8'))
const mainReady = existsSync(resolve(registryRoot, 'scripts', 'build-wiki-bundle.mjs'))

if (!Array.isArray(entries) || entries.length === 0) {
  throw new Error('branches.json must be a non-empty array')
}
if (!entries.some((entry) => entry.slug === '')) {
  throw new Error('branches.json needs one entry without a slug for the main site')
}

const seenSlugs = new Set()
const seenBranches = new Set()
const dev = []
for (const entry of entries) {
  if (typeof entry.label !== 'string' || entry.label.trim() === '') {
    throw new Error(`branches.json: every entry needs a label (${JSON.stringify(entry)})`)
  }
  if (typeof entry.branch !== 'string' || entry.branch.trim() === '') {
    throw new Error(`branches.json: ${entry.label} needs a branch name`)
  }
  if (typeof entry.slug !== 'string') {
    throw new Error(`branches.json: ${entry.label} needs a slug (empty for the main site)`)
  }
  if (seenBranches.has(entry.branch)) {
    throw new Error(`branches.json: duplicate branch "${entry.branch}"`)
  }
  seenBranches.add(entry.branch)
  if (!entry.slug) continue
  if (!/^[a-z0-9][a-z0-9-]*$/.test(entry.slug)) {
    throw new Error(
      `branches.json: slug "${entry.slug}" must be lowercase letters, digits or hyphens`
    )
  }
  if (seenSlugs.has(entry.slug)) {
    throw new Error(`branches.json: duplicate slug "${entry.slug}"`)
  }
  seenSlugs.add(entry.slug)
  dev.push({ label: entry.label, branch: entry.branch, slug: entry.slug })
}

function normalizeSlug(branch, slug) {
  const value = slug ?? branch.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  return /^[a-z0-9][a-z0-9-]{0,79}$/.test(value) &&
    (value === 'main') === (branch === 'main')
    ? value
    : null
}

const eventName = process.env.GITHUB_EVENT_NAME || 'push'
const refName = process.env.GITHUB_REF_NAME || ''
const headRef = process.env.GITHUB_HEAD_REF || ''
const inputBranch = (process.env.INPUT_BRANCH || '').trim()
const skipPages = (process.env.INPUT_SKIP_PAGES || '').toLowerCase() === 'true'
const syncOnly = (process.env.INPUT_SYNC_ONLY || '').toLowerCase() === 'true'

const eventBranch =
  eventName === 'pull_request'
    ? headRef || refName
    : eventName === 'workflow_dispatch' && inputBranch
      ? inputBranch
      : refName
if (!eventBranch) throw new Error('Unable to resolve the branch for this workflow run')

const entry = entries.find((item) => item.branch === eventBranch)
const isRegistered = Boolean(entry)
const eventSlug = normalizeSlug(eventBranch, entry ? entry.slug || undefined : undefined)
if (!eventSlug) {
  throw new Error(`Branch "${eventBranch}" cannot be normalized to a valid branch slug`)
}
const eventLabel = entry?.label ?? eventBranch
const eventBasePath =
  eventSlug === 'main' ? '/music-wiki/' : `/music-wiki/dev/${eventSlug}/`

const mode =
  eventName === 'pull_request'
    ? 'pr'
    : syncOnly || !isRegistered
      ? 'event'
      : 'full'
const deployPages = mode === 'full' && !skipPages
const syncTargets =
  eventName !== 'pull_request' && isRegistered
    ? [{ branch: eventBranch, slug: eventSlug, label: eventLabel }]
    : []
// Before the unified scripts land on main (for example while this PR itself
// runs), the event-only build uses the workflow ref's own code. Once main has
// scripts/build-wiki-bundle.mjs, development branches keep using main's code
// plus their own content.
const selectedRef = process.env.GITHUB_REF || process.env.GITHUB_SHA || ''
const selectedRefName = process.env.GITHUB_REF_NAME || ''
const eventSiteRef = mainReady ? 'main' : selectedRef
const eventContentRef = mainReady
  ? eventBranch === 'main'
    ? ''
    : eventBranch
  : eventBranch !== selectedRefName
    ? eventBranch
    : ''

const summary = []
summary.push('## Music Wiki workflow plan')
summary.push('')
summary.push(`- Event: \`${eventName}\``)
summary.push(`- Branch: \`${eventBranch}\``)
summary.push(`- Registered in \`branches.json\`: ${isRegistered ? 'yes' : 'no'}`)
summary.push(`- Mode: \`${mode}\``)
if (!mainReady) {
  summary.push('- `main` does not yet contain `scripts/build-wiki-bundle.mjs`; event builds bootstrap from the workflow ref code.')
}
if (mode === 'pr') {
  summary.push('- Pull request validation: build and validate only; Pages deployment and content sync are skipped.')
}
if (mode === 'event' && !isRegistered) {
  summary.push('- Branch is not registered in `branches.json`: content validation and wiki-bundle generation run, while Pages deployment and content sync are skipped.')
  summary.push('- Add the branch to `branches.json` on `main` (and sync the workflows once) to publish it as a development preview.')
}
if (syncOnly) {
  summary.push('- `sync_only` was provided: build only the selected branch bundle and run sync webhooks without touching Pages.')
}
if (mode === 'full') {
  summary.push(`- Pages deployment: ${deployPages ? 'enabled (atomic main + development previews)' : 'skipped by workflow_dispatch input `skip_pages`'}`)
  if (skipPages) summary.push('- `skip_pages` was provided: the site is built and validated but GitHub Pages is not deployed.')
}
summary.push(
  `- Sync targets: ${syncTargets.length ? syncTargets.map((target) => `\`${target.slug}\``).join(', ') : 'none'}`
)

const outputs = {
  is_registered: String(isRegistered),
  event_branch: eventBranch,
  event_slug: eventSlug,
  event_label: eventLabel,
  event_base_path: eventBasePath,
  dev_matrix: JSON.stringify(dev),
  sync_targets: JSON.stringify(syncTargets),
  mode,
  deploy_pages: String(deployPages),
  event_site_ref: eventSiteRef,
  event_content_ref: eventContentRef
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n') + '\n',
    'utf8'
  )
} else {
  for (const [name, value] of Object.entries(outputs)) {
    console.log(`${name}=${value}`)
  }
}
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n', 'utf8')
}
console.log(summary.join('\n'))
