export function reviewStatus(pr) {
  const mine = pr.myReviews.nodes[0];
  const current = mine?.commit?.oid === pr.headRefOid;
  const opinions = pr.latestOpinionatedReviews.nodes;
  let decision = pr.reviewDecision;
  // Repositories without a review requirement can have no aggregate decision.
  if (!decision) {
    if (opinions.some((r) => r.state === "CHANGES_REQUESTED"))
      decision = "CHANGES_REQUESTED";
    else if (
      opinions.some(
        (r) => r.state === "APPROVED" && r.commit?.oid === pr.headRefOid,
      )
    )
      decision = "APPROVED";
  }
  return {
    head: pr.headRefOid,
    decision,
    myReview: mine?.state ?? null,
    dismissedReview: mine?.state === "DISMISSED" ? mine.url : undefined,
    reReview: Boolean(mine && (!current || mine.state === "DISMISSED")),
  };
}

export async function wasDismissed(github, job, viewer) {
  const reviewId = job.link?.match(/#pullrequestreview-(\d+)$/)?.[1];
  if (!reviewId || job.link !== job.url + "#pullrequestreview-" + reviewId)
    return false;
  const [, owner, name, , number] = new URL(job.url).pathname.split("/");
  const review = await github(
    "api",
    `repos/${owner}/${name}/pulls/${number}/reviews/${reviewId}`,
  );
  return (
    review.state === "DISMISSED" &&
    review.commit_id === job.sha &&
    review.html_url === job.link &&
    review.user?.login === viewer
  );
}
