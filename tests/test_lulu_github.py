import json
import sqlite3
from contextlib import contextmanager

import httpx
import pytest

from mini_harness.lulu.catalog import Catalog
from mini_harness.lulu.github_public import attach_github


@pytest.fixture
def github(monkeypatch):
    db = sqlite3.connect(":memory:")
    calls = []
    responses = []
    catalog = Catalog(None, db)

    def confirm(title, detail):
        calls.append(("consent", title, detail))
        return bool(responses)

    @contextmanager
    def stream(method, url, **kwargs):
        calls.append(("request", url, kwargs))
        assert method == "GET"
        assert not kwargs["follow_redirects"]
        assert not kwargs["trust_env"]
        assert "Authorization" not in kwargs["headers"]
        assert kwargs["timeout"] <= 10
        response = responses.pop(0)
        if isinstance(response, Exception):
            raise response
        yield response

    monkeypatch.setattr(httpx, "stream", stream)
    attach_github(catalog, confirm)
    try:
        yield catalog, calls, responses
    finally:
        db.close()


def run(catalog, name="github_search", **args):
    return catalog.call("tool_call", {"name": name, "args": args})


def public(repo="psf/requests"):
    return {
        "full_name": repo,
        "private": False,
        "stargazers_count": 42,
        "description": "x" * 1000,
        "html_url": "https://other.example/",
    }


def test_discover_without_request_and_refusal_stops_turn(github):
    catalog, calls, _responses = github
    assert "github_search" in catalog.call("tool_search", {"query": "开源"})
    assert "github_releases" in catalog.call("tool_search", {"query": "发布"})
    assert "language" in catalog.call("tool_show", {"name": "github_search"})
    assert not calls
    assert "未授权" in run(catalog, query="Java")
    assert "未授权" in run(catalog, "github_project", repo="psf/requests")
    assert len(calls) == 1
    assert calls[0][1] == "GitHub 公开查询"
    assert "Java" in calls[0][2]


@pytest.mark.parametrize(
    ("mode", "sort", "qualifier"),
    [
        ("popular", "stars", "pushed:>="),
        ("updated", "updated", "pushed:>="),
        ("new", "stars", "created:>="),
    ],
)
def test_search_scope_approval_and_canonical_source(github, mode, sort, qualifier):
    catalog, calls, responses = github
    responses.append(
        httpx.Response(
            200, json={"items": [public(), public()], "incomplete_results": True}
        )
    )
    result = json.loads(
        run(catalog, query="HTTP", language="Python", mode=mode, days=3, limit=1)
    )
    approval, request = calls
    assert (
        approval[0] == "consent" and "HTTP" in approval[2] and "Python" in approval[2]
    )
    assert result["scope"] in approval[2]
    assert "非官方 Trending" in result["scope"]
    assert result["incomplete"] is True
    assert request[1] == "https://api.github.com/search/repositories"
    params = request[2]["params"]
    assert qualifier in params["q"]
    assert "is:public" in params["q"] and "language:Python" in params["q"]
    assert params["sort"] == sort and params["order"] == "desc"
    assert params["per_page"] == 1
    (item,) = result["items"]
    assert item["url"] == "https://github.com/psf/requests"
    assert len(item["description"]) <= 220


def test_each_query_requires_approval_and_release_links_are_public(github):
    catalog, calls, responses = github
    responses.extend(
        [
            httpx.Response(200, json=public()),
            httpx.Response(
                200,
                json=[
                    {"tag_name": "dev", "draft": True},
                    {"tag_name": "rel/1", "draft": False, "prerelease": True},
                ],
            ),
        ]
    )
    project = json.loads(run(catalog, "github_project", repo="psf/requests"))
    assert project["items"][0]["stars"] == 42
    releases = json.loads(run(catalog, "github_releases", repo="psf/requests"))
    (item,) = releases["items"]
    assert item["prerelease"]
    assert item["url"] == "https://github.com/psf/requests/releases/tag/rel%2F1"
    assert [e[0] for e in calls] == ["consent", "request"] * 2
    assert calls[-1][1] == "https://api.github.com/repos/psf/requests/releases"


def test_untrusted_parameters_rejected_before_confirmation(github):
    catalog, calls, _ = github
    for args in (
        {"query": "a\nb"},
        {"query": "repo:a/b"},
        {"mode": []},
        {"limit": True},
        {"days": 400},
        {"url": "https://other.example"},
    ):
        assert run(catalog, **args).startswith("错误")
    for repo in (
        "a/..",
        "/bad",
        "https://github.com/psf/requests",
        "a/b/owner",
        "a/b?x=1",
    ):
        assert run(catalog, "github_project", repo=repo).startswith("错误")
    assert not calls


@pytest.mark.parametrize(
    ("response", "error"),
    [
        (
            httpx.Response(302, headers={"Location": "https://invalid.example"}),
            "暂时无法",
        ),
        (httpx.Response(429), "限制"),
        (httpx.Response(404), "未找到"),
        (httpx.ReadTimeout("secret detail"), "网络"),
        (httpx.Response(200, content=b" " * 1000001), "太大"),
        (httpx.Response(200, json={**public(), "private": True}), "公开"),
        (httpx.Response(200, json=public("../../unknown")), "公开"),
        (httpx.Response(200, json=[]), "异常"),
    ],
)
def test_errors_never_quote_response_body(github, response, error):
    catalog, _, responses = github
    responses.append(response)
    result = run(catalog, "github_project", repo="psf/requests")
    assert error in result
    assert "secret detail" not in result and "invalid.example" not in result


def test_duplicate_in_same_turn_reuses_approval(github):
    catalog, calls, responses = github
    responses.append(httpx.Response(200, json=public()))
    first = run(catalog, "github_project", repo="psf/requests")
    assert run(catalog, "github_project", repo="psf/requests") == first
    assert len(calls) == 2


@pytest.mark.parametrize("status", [200, 429])
def test_same_turn_reuses_approval_and_result_even_for_default_args(github, status):
    catalog, calls, responses = github
    responses.append(httpx.Response(status, json={"items": [public()]}))
    first = run(catalog, query="HTTP", mode="new")
    again = run(catalog, query=" HTTP ", mode="new", limit=5, days=7)
    assert first == again
    assert [event[0] for event in calls] == ["consent", "request"]
    assert "未授权" in run(catalog, query="HTTP", mode="updated")
    assert len(calls) == 3


def test_result_cache_never_survives_a_turn(github):
    catalog, _, responses = github
    responses.append(httpx.Response(200, json={"items": [public()]}))
    assert "requests" in run(catalog)
    fresh = Catalog(None, catalog.db)
    attach_github(fresh, lambda *_: False)
    assert "未授权" in run(fresh)
