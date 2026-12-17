const pageSize = 30;

function comment(item) {
  return {
    author: item.user?.login ?? "ghost",
    body: item.body ?? "",
    createdAt: item.created_at,
    url: item.html_url,
  };
}

export async function githubIssueRequest(request, response, github) {
  response.setHeader("Content-Type", "application/json");
  const fail = (status, error) => response.writeHead(status).end(JSON.stringify({ error }));
  const post = request.method === "POST";
  if (!post && request.method !== "GET") return fail(405, "Use GET or POST.");
  const origin = "http://" + request.headers.host;
  if ((post || request.headers.origin) && request.headers.origin !== origin)
    return fail(403, "Invalid origin.");

  let url, body, page;
  if (post) {
    if (request.headers["content-type"] !== "application/json")
      return fail(415, "Send the comment as JSON.");
    try {
      request.setEncoding("utf8");
      let json = "";
      for await (const chunk of request) {
        json += chunk;
        if (json.length > 256 * 1024) return fail(413, "The comment is too long.");
      }
      ({ url, body } = JSON.parse(json));
    } catch {
      return fail(400, "Invalid comment request.");
    }
    if (typeof body !== "string" || !body.trim() || body.includes("\0"))
      return fail(400, "Enter a comment.");
    if (body.length > 65536) return fail(413, "The comment is too long.");
  } else {
    const params = new URL(request.url, origin).searchParams;
    url = params.get("url");
    page = Number(params.get("page") ?? 1);
    if (!Number.isSafeInteger(page) || page < 1) return fail(400, "Invalid comment page.");
  }

  const match = typeof url === "string" && /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(url);
  if (!match || /\/\.{1,2}$/.test(match[1])) return fail(400, "Invalid GitHub issue URL.");
  const path = "repos/" + match[1] + "/issues/" + match[2];
  try {
    // The GitHub issues endpoint also returns pull requests.
    const issue = await github("api", path);
    if (issue.pull_request || issue.html_url?.toLowerCase() !== url.toLowerCase())
      return fail(409, "Check the issue link on GitHub.");
    if (post) {
      const result = await github("api", path + "/comments", "--method", "POST", "-f", "body=" + body);
      if (!result?.html_url) throw new Error();
      return response.end(JSON.stringify(comment(result)));
    }
    const comments = issue.comments
      ? await github("api", path + "/comments?per_page=" + pageSize + "&page=" + page)
      : [];
    return response.end(JSON.stringify({
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state,
      author: issue.user?.login ?? "ghost",
      createdAt: issue.created_at,
      comments: comments.map(comment),
      hasMore: page * pageSize < issue.comments,
    }));
  } catch {
    return fail(502, post
      ? "Could not confirm the comment. Check GitHub before you try again."
      : "Could not load this issue. Check your GitHub access and try again.");
  }
}
