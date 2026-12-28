/** Keeps one GitHub issue per DSH version that does not work, and closes it when it does. */
import { isVersion, newer } from './npm.mjs'
import { markdown, titleOf, verdictOf } from './render.mjs'

const MARK = /<!-- dsh-canary:(\S+) -->/
const LIMIT = 60_000 // GitHub takes 65,536 characters.

export function issueBody(r) {
  const text = `<!-- dsh-canary:${r.version} -->\n${markdown(r, 'en')}\n<details><summary>中文</summary>\n\n${markdown(r, 'zh')}\n</details>\n`
  return text.length > LIMIT ? `<!-- dsh-canary:${r.version} -->\n` + markdown(r, 'en').slice(0, LIMIT) : text
}

/** @returns what was done, as lines */
export async function syncIssues(list, { api = 'https://api.github.com', repo, token, run }) {
  const call = async (method, path, body) => {
    const res = await fetch(`${api}/repos/${repo}/${path}`, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
    })
    if (!res.ok) throw Error(`GitHub answered ${res.status} to ${method} ${path.split('?')[0]}`)
    return res.json()
  }
  // Only issues this workflow opened: anyone can write the marker into an issue of their own.
  const open = (await call('GET', 'issues?state=open&per_page=100&creator=' + encodeURIComponent('github-actions[bot]')))
    .flatMap(({ number, body }) => { const version = MARK.exec(body ?? '')?.[1]; return isVersion(version) ? [{ number, version }] : [] })
  const did = [], more = run ? `\n[Run](${run})\n` : ''
  for (const r of list) {
    const verdict = verdictOf(r)
    if (verdict === 'unknown') continue
    if (verdict !== 'ok') {
      // Settled before it was opened, by a newer version of the same run. No later run would close it.
      if (list.some(x => verdictOf(x) === 'ok' && newer(x.version, r.version))) continue
      const mine = open.find(i => i.version === r.version), content = { title: titleOf(r, 'en'), body: issueBody(r) + more }
      const { number } = await call(mine ? 'PATCH' : 'POST', mine ? 'issues/' + mine.number : 'issues', content)
      did.push(`${mine ? 'updated' : 'opened'} #${number} for DSH ${r.version}`)
      continue
    }
    // A newer version that works also settles the older ones: nobody gets those from npm's tags any more.
    for (const i of open.filter(i => !newer(i.version, r.version))) {
      await call('POST', `issues/${i.number}/comments`, { body: `Works on DSH ${r.version} with commit ${r.commit}.\n\n在 DSH ${r.version} 上已经好了。\n${more}` })
      await call('PATCH', 'issues/' + i.number, { state: 'closed', state_reason: 'completed' })
      did.push(`closed #${i.number} (DSH ${i.version})`)
    }
  }
  return did
}
