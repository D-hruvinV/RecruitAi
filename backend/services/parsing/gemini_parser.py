import logging
import time

from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_groq import ChatGroq
from backend.core.config import get_settings
from backend.schemas.ingest import ParsedResume

logger = logging.getLogger(__name__)

_gemini_llm = None
_groq_llm = None


def _get_gemini_llm() -> ChatGoogleGenerativeAI:
    global _gemini_llm
    if _gemini_llm is None:
        settings = get_settings()
        _gemini_llm = ChatGoogleGenerativeAI(
            model=settings.GEMINI_MODEL,
            google_api_key=settings.GEMINI_API_KEY,
            temperature=0,
            max_retries=1,
            timeout=30,
        )
    return _gemini_llm


def _get_groq_llm() -> ChatGroq:
    global _groq_llm
    if _groq_llm is None:
        settings = get_settings()
        _groq_llm = ChatGroq(
            model="llama-3.3-70b-versatile",
            api_key=settings.GROQ_API_KEY,
            temperature=0,
            max_retries=2,
            timeout=30,
        )
    return _groq_llm


_RESUME_PROMPT = (
    "You are an expert resume parser. Extract structured data from the "
    "following resume text. Rules:\n"
    "- Return null for any field you cannot confidently extract.\n"
    "- Do NOT hallucinate information that is not in the text.\n"
    "- Normalize skill names: 'JS' -> 'JavaScript', 'React.js' -> 'React', "
    "'TS' -> 'TypeScript', 'Postgres' -> 'PostgreSQL', etc.\n"
    "- CRITICAL for years_experience: Calculate TOTAL years by summing "
    "durations across ALL positions in work history. "
    "'2018-2021' = 3 years, '2021-Present' = count from 2021 to now. "
    "Round to nearest integer. NEVER default to 0 — if the candidate "
    "has ANY work experience listed, the value MUST be >= 1. "
    "If dates are ambiguous, estimate conservatively but not zero.\n"
    "- confidence_score: rate 0.0-1.0 how confident you are in the "
    "overall extraction quality.\n\n"
)


def _parse_with_fallback(prompt: str) -> ParsedResume:
    """Try Gemini first, fall back to Groq on any error (rate limit, timeout, etc)."""
    # ── Attempt 1: Gemini ────────────────────────────────────────
    try:
        llm = _get_gemini_llm()
        structured = llm.with_structured_output(ParsedResume)
        result = structured.invoke(prompt)
        logger.info("Parsed with Gemini OK: %s", result.full_name)
        return result
    except Exception as e:
        logger.warning("Gemini failed (%s), falling back to Groq", e)

    # ── Attempt 2: Groq (free, fast) ────────────────────────────
    llm = _get_groq_llm()
    structured = llm.with_structured_output(ParsedResume)
    result = structured.invoke(prompt)
    logger.info("Parsed with Groq OK: %s", result.full_name)
    return result


def parse_resume(raw_text: str) -> ParsedResume:
    """Parse a standard resume with Gemini → Groq fallback."""
    prompt = f"{_RESUME_PROMPT}RESUME TEXT:\n{raw_text}"
    return _parse_with_fallback(prompt)
