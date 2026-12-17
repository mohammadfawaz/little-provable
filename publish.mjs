import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
async function api(path, body) {
  const args = body
    ? ["api", path, "--method", "POST", "--input", "-"]
    : ["api", path];
  const command = exec("gh", args, {
    timeout: 25000,
    maxBuffer: 8 * 1024 * 1024,
  });
  command.child.stdin.on("error", () => {});
  command.child.stdin.end(body ? JSON.stringify(body) : undefined);
  const { stdout } = await command;
  return JSON.parse(stdout);
}
async function pages(call, path) {
  const values = [];
  for (let page = 1; ; page++) {
    const rows = await call(path + "?per_page=100&page=" + page);
    values.push(...rows);
    if (rows.length < 100) return values;
  }
}

export async function publishReview(url, sha, decision, call = api, signal) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(
    url,
  );
  if (!match || !/^([a-f0-9]{40})$/.test(sha))
    throw new Error("Invalid review target.");
  const { event, comments } = decision;
  if (
    !Array.isArray(comments) ||
    !["APPROVE", "COMMENT"].includes(event) ||
    (event === "APPROVE") !== (comments.length === 0)
  )
    throw new Error("Review incomplete. No publication attempted.");
  const payload = { commit_id: sha, event };
  if (comments.length)
    payload.comments = comments.map(({ body, path, line, side }) => {
      if (
        !body?.trim() ||
        !path ||
        !Number.isSafeInteger(line) ||
        line < 1 ||
        !["LEFT", "RIGHT"].includes(side)
      )
        throw new Error("Invalid inline comment.");
      return { body, path, line, side };
    });
  const base = "repos/" + match[1] + "/pulls/" + match[2];
  const reviews = base + "/reviews";
  const [viewer, existing] = await Promise.all([
    call("user"),
    pages(call, reviews),
  ]);
  const mine = existing.filter((r) => r.user.login === viewer.login);
  if (mine.some((r) => r.state === "PENDING"))
    throw new Error("A pending review already exists on GitHub.");
  const state = event === "APPROVE" ? "APPROVED" : "COMMENTED";
  const same = (r) =>
    r.user.login === viewer.login &&
    r.commit_id === sha &&
    r.state === state &&
    !r.body;
  const pull = await call(base);
  if (
    pull.state !== "open" ||
    pull.draft ||
    pull.head.sha !== sha ||
    pull.user.login === viewer.login
  )
    throw new Error(
      "PR changed, closed, is a draft, or belongs to you. Refresh before reviewing.",
    );
  async function verify(review) {
    if (!same(review)) throw new Error("Unexpected review state.");
    if (comments.length) {
      const actual = await pages(call, reviews + "/" + review.id + "/comments");
      if (
        actual.length !== comments.length ||
        !comments.every((c) =>
          actual.some(
            (a) =>
              a.user.login === viewer.login &&
              a.commit_id === sha &&
              a.body === c.body &&
              a.path === c.path &&
              a.line === c.line &&
              a.side === c.side,
          ),
        )
      )
        throw new Error("Inline comments could not be verified.");
    }
    return review.html_url;
  }
  const prior = mine
    .filter(
      (r) =>
        r.commit_id === sha &&
        ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"].includes(r.state),
    )
    .at(-1);
  if (prior) return verify(prior);
  signal?.throwIfAborted();
  try {
    const submitted = await call(reviews, payload);
    return await verify(await call(reviews + "/" + submitted.id));
  } catch {
    const results = await pages(call, reviews);
    const found = results.find(same);
    if (found) return verify(found);
    throw new Error(
      "Publication could not be verified. Check the PR on GitHub before retrying.",
    );
  }
}
