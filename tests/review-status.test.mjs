import test from "node:test";
import assert from "node:assert/strict";
import { reviewStatus, wasDismissed } from "../review-status.mjs";

test("Only a confirmed dismissal of the saved review permits a repeat review", async () => {
  const url = "https://github.com/team/compiler/pull/42";
  const link = url + "#pullrequestreview-1234";
  const sha = "a".repeat(40);
  const job = { url, link, sha };
  const mine = { url: link, commit: { oid: sha }, state: "DISMISSED" };
  const status = reviewStatus({
    headRefOid: sha,
    myReviews: { nodes: [mine] },
    latestOpinionatedReviews: { nodes: [] },
  });
  assert.equal(status.dismissedReview, link);
  assert.equal(status.reReview, true);
  const review = {
    html_url: link,
    commit_id: sha,
    user: { login: "tester" },
    state: "DISMISSED",
  };
  const github = async (...args) => {
    assert.deepEqual(args, ["api", "repos/team/compiler/pulls/42/reviews/1234"]);
    return review;
  };
  assert.equal(await wasDismissed(github, job, "tester"), true);
  assert.equal(await wasDismissed(github, job, "other"), false);
  assert.equal(
    await wasDismissed(github, { ...job, sha: "old" }, "tester"),
    false,
  );
  review.state = "APPROVED";
  assert.equal(await wasDismissed(github, job, "tester"), false);
});
