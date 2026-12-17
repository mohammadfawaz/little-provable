// Only the current user message can authorize a merge. Never parse the review or chat history.
export function requestsMerge(message) {
  const command = message.trim().toLowerCase().replace(/\s+/g, " ");
  return /^(?:please |pls |go ahead and |(?:can|could|would) you (?:please )?)?(?:squash and )?merge(?: (?:it|this|this one|(?:this |the )?(?:pr|pull request)))?(?: yourself)?(?: now)?(?:,? please)?[.!]*$/.test(
    command,
  );
}

export async function readPullActions(github, url) {
  const match = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match || /^(?:\.|\.\.)$/.test(match[2])) throw new Error("Invalid PR.");
  const [, owner, repository, number] = match;
  const query = `query($owner:String!, $repo:String!, $number:Int!) {
    repository(owner:$owner, name:$repo) {
      viewerPermission squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
      pullRequest(number:$number) {
        state isDraft headRefOid baseRefName headRefName viewerCanUpdateBranch
        mergeable mergeStateStatus reviewDecision
        commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }`;
  const { data } = await github("api", "graphql", "-f", "query=" + query,
    "-f", "owner=" + owner, "-f", "repo=" + repository, "-F", "number=" + number);
  const pr = data?.repository?.pullRequest;
  if (!pr) throw new Error("Could not read CI status from GitHub.");
  const repo = data.repository;
  const open = pr.state === "OPEN" && !pr.isDraft;
  const writable = ["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission);
  const ready = open && writable && pr.mergeable === "MERGEABLE" &&
    ["CLEAN", "UNSTABLE"].includes(pr.mergeStateStatus) &&
    !["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision);
  const method = repo.squashMergeAllowed ? "squash" : repo.mergeCommitAllowed ? "merge" :
    repo.rebaseMergeAllowed ? "rebase" : null;
  return {
    head: pr.headRefOid,
    base: pr.baseRefName,
    branch: pr.headRefName,
    ci: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
    canUpdate: open && pr.viewerCanUpdateBranch && pr.mergeStateStatus === "BEHIND",
    mergeMethod: ready ? method : null,
    checking: open && pr.mergeStateStatus === "UNKNOWN",
  };
}

export async function applyPullAction(github, input) {
  const { url, sha, action, method } = input;
  const status = await readPullActions(github, url);
  if (!sha || sha !== status.head || input.base !== status.base)
    throw new Error("The PR changed. Refresh and check the latest commit.");
  const [owner, repo, , number] = new URL(url).pathname.slice(1).split("/");
  const path = "repos/" + owner + "/" + repo + "/pulls/" + number;
  if (action === "update-branch") {
    if (!status.canUpdate) throw new Error("GitHub no longer offers a branch update.");
    await github("api", path + "/update-branch", "--method", "PUT", "-f", "expected_head_sha=" + sha);
    return { message: "GitHub is updating the branch." };
  }
  if (action !== "merge-pr" || !status.mergeMethod || status.mergeMethod !== method)
    throw new Error("GitHub is not ready to merge this PR. Refresh its status.");
  const result = await github("api", path + "/merge", "--method", "PUT",
    "-f", "sha=" + sha, "-f", "merge_method=" + method);
  if (!result.merged) throw new Error("GitHub did not confirm the merge. Refresh the PR.");
  return { message: "Merged on GitHub." };
}

export async function reviewActions(github, job, action, runId) {
  const [owner, repo, , number] = new URL(job.url).pathname.slice(1).split("/");
  const repository = "repos/" + owner + "/" + repo;
  const path = repository + "/pulls/" + number;
  const pr = await github("api", path);
  const current = pr.state === "open" && !pr.draft && pr.head.sha === job.sha;
  const reviewed =
    Boolean(job.link) &&
    (job.review?.outcome === "approved" ||
      job.message.startsWith("Approval verified."));
  const canMerge =
    current &&
    reviewed &&
    !job.running &&
    ["clean", "unstable"].includes(pr.mergeable_state);
  if (action === "merge") {
    if (pr.merged)
      return {
        message: "Already merged on GitHub.",
        state: "merged",
        canMerge: false,
        runs: [],
      };
    if (pr.state !== "open") throw new Error("This PR is closed.");
    if (pr.draft) throw new Error("This PR is a draft.");
    if (pr.head.sha !== job.sha)
      throw new Error(
        "The PR has new commits. Review the latest commit before merging.",
      );
    if (!reviewed || job.running || job.failed)
      throw new Error(
        "This review has no verified approval for the current commit.",
      );
    if (!canMerge)
      throw new Error(
        "GitHub reports the merge status as “" +
          (pr.mergeable_state || "unknown") +
          "”. The PR is not ready to merge.",
      );
    const reviewId = job.link.match(/#pullrequestreview-(\d+)$/)?.[1];
    if (!reviewId) throw new Error("Could not identify the GitHub approval.");
    const approval = await github("api", path + "/reviews/" + reviewId);
    if (
      approval.state !== "APPROVED" ||
      approval.commit_id !== job.sha ||
      approval.html_url !== job.link
    )
      throw new Error(
        "GitHub no longer confirms this approval for the reviewed commit.",
      );
    const result = await github(
      "api",
      path + "/merge",
      "--method",
      "PUT",
      "-f",
      "sha=" + job.sha,
      "-f",
      "merge_method=squash",
    );
    if (!result.merged)
      throw new Error("GitHub did not merge this pull request.");
    return {
      message:
        "Squash-merged " +
        owner +
        "/" +
        repo +
        " #" +
        number +
        " on GitHub." +
        (result.sha ? " Commit " + result.sha.slice(0, 8) + "." : ""),
      state: "merged",
      canMerge: false,
      runs: [],
    };
  }
  let runs = [];
  if (current) {
    const result = await github(
      "api",
      repository + "/actions/runs",
      "--method",
      "GET",
      "-f",
      "event=pull_request",
      "-f",
      "status=action_required",
      "-f",
      "head_sha=" + job.sha,
      "-F",
      "per_page=100",
    ).catch((error) => {
      if (action === "approve-workflow") throw error;
      return { workflow_runs: [] };
    });
    runs = result.workflow_runs.filter(
      (run) =>
        run.head_sha === job.sha &&
        run.status === "action_required" &&
        run.event === "pull_request" &&
        run.head_repository?.id === pr.head.repo?.id &&
        run.head_branch === pr.head.ref,
    );
  }
  if (action === "approve-workflow") {
    if (!runs.some((run) => run.id === runId))
      throw new Error(
        "This workflow is no longer awaiting approval for the reviewed commit.",
      );
    await github(
      "api",
      repository + "/actions/runs/" + runId + "/approve",
      "--method",
      "POST",
    );
    return {
      message: "Workflow approved on GitHub.",
      canMerge: false,
      runs: [],
    };
  }
  return {
    state: pr.merged ? "merged" : pr.state,
    reviewedCommitIsCurrent: current,
    mergeStatus: pr.mergeable_state,
    ...await readPullActions(github, job.url).catch(() => ({ ci: "UNKNOWN" })),
    canMerge,
    runs: runs.map(({ id, name }) => ({ id, name })),
  };
}
