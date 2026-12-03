"""External web research lane.

Answers questions that need public information (markets, competitors,
industry news, technology trends) from live web sources, with citations.

Strictly separate from the internal data lane:

* Nothing from the internal datasets is ever sent to a search provider; only
  the user's question (after a PII check) leaves the server.
* Every finding must cite at least one retrieved source, and every number in
  a finding must appear in the text of a source it cites. Findings that fail
  either check are dropped, never shown (hallucination guardrail).
* The payload is labelled ``trust: "external"`` so the UI shows it in its own
  section and never as an internal company figure.

Search providers (WEB_SEARCH_PROVIDER): ``tavily`` (TAVILY_API_KEY),
``brave`` (BRAVE_SEARCH_API_KEY), ``duckduckgo`` (no key), or ``auto`` (the
first configured of tavily, brave, duckduckgo). Pages are fetched with an
SSRF guard: http(s) only, public IP addresses only, size and time limits.
"""

import ipaddress
import json
import re
import socket
import threading
import time
from datetime import datetime, timezone
from html import unescape
from html.parser import HTMLParser
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import httpx

from backend.config import settings
from backend.guardrails import EMAIL_VALUE, PHONE_IN_TEXT
from backend.observability import logger, record_span

USER_AGENT = "QueryableResearchBot/1.0 (+web research lane)"
DISCLAIMER = (
    "External published information from the web. It is not verified internal company data "
    "and must not be used as a substitute for internal figures."
)
MAX_PAGE_BYTES = 1_500_000
MAX_SOURCE_CHARS = 4000
MAX_REDIRECTS = 3

# ---------------------------------------------------------------- errors


class ResearchUnavailable(Exception):
    """Web research is switched off or no provider could be reached."""


class ResearchBlocked(Exception):
    """The question cannot be sent to an external service (e.g. it contains PII)."""


# ---------------------------------------------------------------- SSRF-safe fetching


def _public_address(host):
    """True when every address ``host`` resolves to is a public unicast IP."""

    try:
        infos = socket.getaddrinfo(host, None)
    except (socket.gaierror, UnicodeError, OSError):
        return False
    if not infos:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
                or ip.is_reserved or ip.is_unspecified or not ip.is_global):
            return False
    return True


def safe_url(url):
    """Return ``url`` if it may be fetched (http/https to a public host), else None."""

    try:
        parts = urlparse(url)
    except ValueError:
        return None
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        return None
    if parts.username or parts.password:
        return None
    if parts.port not in (None, 80, 443):
        return None
    host = parts.hostname.lower()
    if host in {"localhost"} or host.endswith((".local", ".internal", ".localhost")):
        return None
    if not _public_address(host):
        return None
    return url


class _TextExtractor(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "nav", "footer", "header", "form", "aside", "iframe"}
    BLOCK = {"p", "div", "li", "br", "h1", "h2", "h3", "h4", "tr", "section", "article", "table"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.title, self._skip, self._in_title = [], "", 0, False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self._skip += 1
        elif tag == "title":
            self._in_title = True
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self._skip:
            self._skip -= 1
        elif tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self._skip:
            self.parts.append(data)


def html_to_text(html):
    parser = _TextExtractor()
    try:
        parser.feed(html)
    except Exception:  # noqa: BLE001 - malformed pages still yield what was parsed
        pass
    text = "".join(parser.parts)
    lines = [re.sub(r"\s+", " ", line).strip() for line in text.splitlines()]
    # Keep sentences, drop menu-like fragments.
    lines = [line for line in lines if len(line) > 40]
    return parser.title.strip(), "\n".join(lines)


def fetch_page(url, client=None):
    """Fetch a public page as text, re-checking every redirect against the SSRF guard."""

    own = client is None
    client = client or httpx.Client(timeout=settings.web_fetch_timeout_seconds, follow_redirects=False,
                                    headers={"User-Agent": USER_AGENT})
    try:
        current = url
        for _ in range(MAX_REDIRECTS + 1):
            if not safe_url(current):
                return None
            with client.stream("GET", current) as response:
                if response.is_redirect:
                    current = urljoin(current, response.headers.get("location", ""))
                    continue
                if response.status_code != 200:
                    return None
                kind = response.headers.get("content-type", "")
                if "html" not in kind and "text/plain" not in kind:
                    return None
                body = b""
                for chunk in response.iter_bytes():
                    body += chunk
                    if len(body) > MAX_PAGE_BYTES:
                        break
                text = body.decode(response.encoding or "utf-8", errors="replace")
                if "html" in kind:
                    title, text = html_to_text(text)
                else:
                    title = ""
                return {"url": current, "title": title, "text": text[:MAX_SOURCE_CHARS]}
        return None
    except httpx.HTTPError:
        return None
    finally:
        if own:
            client.close()


# ---------------------------------------------------------------- search providers


def _domain(url):
    host = (urlparse(url).hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def _search_tavily(query, limit):
    response = httpx.post(
        "https://api.tavily.com/search",
        json={"query": query, "max_results": limit, "search_depth": "advanced",
              "include_answer": False, "include_raw_content": False},
        headers={"Authorization": f"Bearer {settings.tavily_api_key}"},
        timeout=settings.web_fetch_timeout_seconds + 7,
    )
    response.raise_for_status()
    results = []
    for item in response.json().get("results", [])[:limit]:
        results.append({"title": item.get("title") or "", "url": item.get("url") or "",
                        "snippet": (item.get("content") or "")[:MAX_SOURCE_CHARS],
                        "published": item.get("published_date"), "has_content": True})
    return results


def _search_brave(query, limit):
    response = httpx.get(
        "https://api.search.brave.com/res/v1/web/search",
        params={"q": query, "count": limit},
        headers={"X-Subscription-Token": settings.brave_search_api_key, "Accept": "application/json"},
        timeout=settings.web_fetch_timeout_seconds + 2,
    )
    response.raise_for_status()
    results = []
    for item in (response.json().get("web") or {}).get("results", [])[:limit]:
        snippet = re.sub(r"<[^>]+>", "", item.get("description") or "")
        results.append({"title": unescape(item.get("title") or ""), "url": item.get("url") or "",
                        "snippet": unescape(snippet), "published": item.get("page_age"), "has_content": False})
    return results


_DDG_RESULT = re.compile(
    r'<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)</a>.*?class="result__snippet"[^>]*>(.*?)</a>',
    re.S,
)


def _ddg_target(href):
    """DuckDuckGo wraps result links in /l/?uddg=<url>."""

    if href.startswith("//"):
        href = "https:" + href
    parts = urlparse(href)
    if parts.path.startswith("/l/"):
        target = parse_qs(parts.query).get("uddg", [""])[0]
        return unquote(target)
    return href


def _search_duckduckgo(query, limit):
    response = httpx.post(
        "https://html.duckduckgo.com/html/",
        data={"q": query},
        headers={"User-Agent": USER_AGENT},
        timeout=settings.web_fetch_timeout_seconds + 2,
    )
    response.raise_for_status()
    results = []
    for href, title, snippet in _DDG_RESULT.findall(response.text):
        url = _ddg_target(unescape(href))
        if "duckduckgo.com" in url or not url.startswith("http"):
            continue  # ads and internal links
        results.append({"title": unescape(re.sub(r"<[^>]+>", "", title)).strip(), "url": url,
                        "snippet": unescape(re.sub(r"<[^>]+>", "", snippet)).strip(),
                        "published": None, "has_content": False})
        if len(results) >= limit:
            break
    return results


def _search_openrouter(query, limit):
    """OpenRouter's web plugin: only the URL citations it returns are used.

    The model's own prose is discarded; each cited page (title, URL and the
    excerpt the plugin read) becomes a source, and the normal synthesis and
    guardrail run on those sources like any other provider's.
    """

    from backend.config import openrouter_routing

    response = httpx.post(
        f"{settings.openrouter_base_url.rstrip('/')}/chat/completions",
        headers={"Authorization": f"Bearer {settings.openrouter_api_key}"},
        json={
            "model": settings.agent_model,
            "messages": [{"role": "user", "content": f"Find reliable, recent public sources about: {query}"}],
            "plugins": [{"id": "web", "max_results": limit}],
            "max_tokens": 300,
            **openrouter_routing(settings.agent_model),
        },
        timeout=settings.web_fetch_timeout_seconds + 30,
    )
    response.raise_for_status()
    message = ((response.json().get("choices") or [{}])[0].get("message") or {})
    results, seen = [], set()
    for note in message.get("annotations") or []:
        cite = note.get("url_citation") if isinstance(note, dict) else None
        if not isinstance(cite, dict) or not cite.get("url") or cite["url"] in seen:
            continue
        seen.add(cite["url"])
        content = (cite.get("content") or "").strip()
        results.append({"title": cite.get("title") or "", "url": cite["url"], "snippet": content[:MAX_SOURCE_CHARS],
                        "published": None, "has_content": len(content) > 200})
        if len(results) >= limit:
            break
    return results


PROVIDERS = {"tavily": _search_tavily, "brave": _search_brave, "openrouter": _search_openrouter,
             "duckduckgo": _search_duckduckgo}


def configured_providers():
    """Providers to try, in order, for the current settings."""

    choice = settings.web_search_provider
    keyed = {"tavily": bool(settings.tavily_api_key), "brave": bool(settings.brave_search_api_key),
             "openrouter": bool(settings.openrouter_api_key), "duckduckgo": True}
    if choice in PROVIDERS:
        return [choice] if keyed[choice] else []
    return [name for name in ("tavily", "brave", "openrouter", "duckduckgo") if keyed[name]]


def status():
    providers = configured_providers() if settings.web_research_enabled else []
    return {"enabled": bool(settings.web_research_enabled and providers), "providers": providers}


# ---------------------------------------------------------------- query building and caching

_FILLER = re.compile(
    r"^(please\s+)?(can you\s+|could you\s+)?(search( the web)?( for)?|look up|research|find( me)?|tell me|"
    r"what('s| is| are)? the latest( on)?|google)\s+",
    re.I,
)


def search_query(question):
    """A search-engine query from the question (no internal data added)."""

    text = " ".join(question.split())
    text = _FILLER.sub("", text).strip(" ?.!")
    return text[:200] or question[:200]


_CACHE = {}
_CACHE_LOCK = threading.Lock()


def _cached(key):
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and time.monotonic() - hit[0] < settings.web_cache_seconds:
            return hit[1]
        _CACHE.pop(key, None)
        return None


def _store(key, value):
    with _CACHE_LOCK:
        if len(_CACHE) > 200:
            _CACHE.pop(next(iter(_CACHE)))
        _CACHE[key] = (time.monotonic(), value)


# ---------------------------------------------------------------- grounding


_NUMBER = re.compile(r"(?<![\w.])[-+]?\$?\d[\d,]*(?:\.\d+)?\s*(?:%|percent|[kKmMbB]n?\b|million|billion|trillion)?")
_YEAR = re.compile(r"^(19|20)\d{2}$")


def _numbers(text):
    """Numbers stated in ``text``, normalised (commas, $ and spacing removed).

    Years are left out: "in 2024" is a date, not a figure to verify.
    """

    found = set()
    for raw in _NUMBER.findall(text or ""):
        token = raw.strip().lower().replace(",", "").replace("$", "").replace(" ", "")
        core = re.match(r"[-+]?\d+(?:\.\d+)?", token)
        if not core:
            continue
        value = core.group(0).lstrip("+")
        if _YEAR.match(value) and token == value:
            continue
        if len(value.replace("-", "").replace(".", "")) == 1 and token == value:
            continue  # single digits ("3 vendors") are too common to verify meaningfully
        found.add(value)
    return found


def _number_in_sources(number, texts):
    plain = number.lstrip("-")
    variants = {plain}
    if "." in plain:
        variants.add(plain.rstrip("0").rstrip("."))
    else:
        # 1500 may be written 1,500 in the source.
        variants.add(f"{int(plain):,}" if plain.isdigit() else plain)
    for text in texts:
        if any(re.search(rf"(?<![\d.]){re.escape(v)}(?![\d])", text) for v in variants):
            return True
    return False


def verify_findings(findings, sources):
    """Keep findings that cite real sources and whose numbers those sources contain."""

    by_id = {s["id"]: s for s in sources}
    kept, dropped = [], []
    for finding in findings:
        text = str(finding.get("text") or "").strip()
        cites = [c for c in finding.get("sources") or [] if isinstance(c, int) and c in by_id]
        if not text:
            continue
        if not cites:
            dropped.append({"text": text, "reason": "no valid source citation"})
            continue
        texts = [f"{by_id[c]['title']}\n{by_id[c]['snippet']}\n{by_id[c].get('content', '')}" for c in cites]
        unsupported = [n for n in _numbers(text) if not _number_in_sources(n, texts)]
        if unsupported:
            dropped.append({"text": text, "reason": "numbers not found in cited sources: " + ", ".join(sorted(unsupported))})
            continue
        kept.append({"text": text, "sources": sorted(set(cites))})
    return kept, dropped


# ---------------------------------------------------------------- synthesis

SYNTHESIS_PROMPT = """You summarise web search results for a business analyst.

Rules:
- Use ONLY the numbered sources below. Do not add facts from memory.
- Every finding must cite the source ids it relies on.
- Copy numbers exactly as the source states them. Never estimate, convert or combine numbers.
- If the sources disagree, say so. If they do not answer the question, say what is missing in "gaps".
- These are external public sources. Never describe them as the user's company data.

Question: {question}

Sources:
{sources}

Return JSON only:
{{"findings": [{{"text": "one sentence", "sources": [1, 2]}}], "gaps": "what the sources do not cover, or empty"}}
Give 3 to 6 findings, most important first."""


def _llm_synthesis(question, sources):
    from backend import langchain_agent  # heavy import; only needed here

    blocks = []
    for s in sources:
        body = (s.get("content") or s["snippet"])[:1500]
        blocks.append(f"[{s['id']}] {s['title']} ({s['domain']}{', ' + s['published'] if s.get('published') else ''})\n{body}")
    prompt = SYNTHESIS_PROMPT.format(question=question, sources="\n\n".join(blocks))
    response = langchain_agent.monitored_llm_invoke(prompt, "web research synthesis")
    text = langchain_agent.remove_markdown_fences(langchain_agent.clean_response(response.content))
    match = re.search(r"\{.*\}", text, re.S)
    data = json.loads(match.group(0) if match else text)
    findings = data.get("findings") if isinstance(data, dict) else None
    if not isinstance(findings, list):
        raise ValueError("synthesis returned no findings list")
    return findings, str(data.get("gaps") or "").strip()


def _extractive(sources):
    """No-LLM fallback: each source's own snippet, cited to itself."""

    findings = []
    for s in sources:
        sentence = re.split(r"(?<=[.!?])\s", s["snippet"].strip())[0][:300]
        if sentence:
            findings.append({"text": sentence, "sources": [s["id"]]})
    return findings[:6]


# ---------------------------------------------------------------- entry point


def check_shareable(question):
    """Refuse to send personal data to a third-party search service."""

    if EMAIL_VALUE.search(question) or PHONE_IN_TEXT.search(question):
        raise ResearchBlocked(
            "This question contains an email address or phone number, so it was not sent to the web. "
            "Remove the personal details and ask again."
        )


def research(question, limit=None, synthesize=True):
    """Search, read and summarise the web for ``question``.

    Returns the ``web_research`` payload; raises ResearchUnavailable or
    ResearchBlocked. Never touches the internal database.
    """

    if not settings.web_research_enabled:
        raise ResearchUnavailable("Web research is switched off (WEB_RESEARCH_ENABLED=false).")
    check_shareable(question)
    providers = configured_providers()
    if not providers:
        raise ResearchUnavailable("No web search provider is configured.")
    limit = limit or settings.web_max_sources
    query = search_query(question)
    cached = _cached(query.lower())
    if cached:
        return {**cached, "cached": True}

    started = time.perf_counter()
    results, used, errors = [], None, []
    for name in providers:
        try:
            results = PROVIDERS[name](query, limit)
        except Exception as error:  # noqa: BLE001 - try the next provider
            errors.append(f"{name}: {type(error).__name__}")
            logger.warning("web search via %s failed: %s", name, error)
            continue
        if results:
            used = name
            break
    record_span("web search", time.perf_counter() - started, kind="tool", provider=used, results=len(results))
    if not results:
        raise ResearchUnavailable("The web search returned no results" + (f" ({'; '.join(errors)})" if errors else "") + ".")

    sources, seen = [], set()
    for item in results:
        url = item["url"]
        if not url or url in seen or not url.startswith(("http://", "https://")):
            continue
        seen.add(url)
        sources.append({"id": len(sources) + 1, "title": item["title"] or _domain(url), "url": url,
                        "domain": _domain(url), "snippet": item["snippet"], "published": item.get("published"),
                        "has_content": item.get("has_content", False)})

    # Read the top pages when the provider gave only short snippets.
    started = time.perf_counter()
    to_read = [s for s in sources if not s["has_content"]][: settings.web_pages_to_read]
    if to_read:
        with httpx.Client(timeout=settings.web_fetch_timeout_seconds, follow_redirects=False,
                          headers={"User-Agent": USER_AGENT}) as client:
            for source in to_read:
                page = fetch_page(source["url"], client)
                if page and page["text"]:
                    source["content"] = page["text"]
    record_span("web page reads", time.perf_counter() - started, kind="tool", pages=len(to_read))

    findings, gaps, method = [], "", "extractive"
    if synthesize and settings.openrouter_api_key:
        try:
            findings, gaps = _llm_synthesis(question, sources)
            method = "llm"
        except Exception as error:  # noqa: BLE001 - fall back to the sources' own words
            logger.warning("web synthesis failed: %s", error)
    if not findings:
        findings, method = _extractive(sources), "extractive"
    kept, dropped = verify_findings(findings, sources)

    payload = {
        "lane": "external",
        "trust": "external",
        "question": question,
        "query": query,
        "provider": used,
        "method": method,
        "retrieved_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "findings": kept,
        "gaps": gaps,
        "removed": dropped,
        "sources": [{k: s.get(k) for k in ("id", "title", "url", "domain", "snippet", "published")}
                    | {"read": bool(s.get("content")) or s["has_content"]} for s in sources],
        "disclaimer": DISCLAIMER,
    }
    _store(query.lower(), payload)
    return payload
