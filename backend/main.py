from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from fastapi.middleware.cors import CORSMiddleware
from graph import builder, extract_engagement_tags

MAX_TEXT_CHARS = 50_000
MIN_TEXT_CHARS = 20

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
@app.get("/health")
async def health_check():
    return {"status": "ok"}


class EvalRequest(BaseModel):
    text: str
    thread_id: str = "default"


def _classify_backend_exception(exc: Exception) -> HTTPException:
    message = str(exc)
    lower = message.lower()

    if "groq_api_key" in lower or "api key" in lower or "authentication" in lower or "401" in lower:
        return HTTPException(
            status_code=503,
            detail="Evaluation LLM service is not properly configured (missing or invalid GROQ_API_KEY).",
        )
    if "rate limit" in lower or "rate_limit" in lower or "429" in lower:
        return HTTPException(
            status_code=429,
            detail="Upstream AI model rate limit reached. Please wait 30–60 seconds and try again.",
        )
    if "timeout" in lower or "timed out" in lower:
        return HTTPException(
            status_code=504,
            detail="The upstream AI provider timed out while generating your scorecard. Please retry.",
        )
    if "connection" in lower or "unreachable" in lower or "dns" in lower:
        return HTTPException(
            status_code=503,
            detail="Could not reach the upstream AI provider. Please try again in a moment.",
        )

    safe_detail = message.strip() or exc.__class__.__name__
    return HTTPException(
        status_code=500,
        detail=f"Evaluation pipeline error ({exc.__class__.__name__}): {safe_detail[:240]}",
    )


@app.post("/evaluate")
async def evaluate_text(req: EvalRequest):
    cleaned_text = req.text.strip()
    if not cleaned_text:
        raise HTTPException(
            status_code=400,
            detail="Submitted text is empty. Please provide an academic paragraph to evaluate.",
        )
    if len(cleaned_text) < MIN_TEXT_CHARS:
        raise HTTPException(
            status_code=400,
            detail=f"Submitted text is too short ({len(cleaned_text)} characters). Minimum {MIN_TEXT_CHARS} characters required.",
        )
    if len(cleaned_text) > MAX_TEXT_CHARS:
        raise HTTPException(
            status_code=413,
            detail=f"Submitted text is {len(cleaned_text):,} characters, exceeding the {MAX_TEXT_CHARS:,}-character limit.",
        )

    try:
        print("\n=== INCOMING API REQUEST ===")

        runner = builder.compile() if hasattr(builder, "compile") else builder
        result = runner.invoke({
            "academic_text": cleaned_text,
            "critiques": [],
            "tags": [],
            "final_scorecard": "",
            "status": ""
        })
        print("LangGraph Scorecard Complete.")

        eval_status = result.get("status", "passed")
        if eval_status == "rejected":
            final_tags = []
        else:
            final_tags = result.get("tags") or extract_engagement_tags(cleaned_text)

        print(f"Final Tags sent to React: {final_tags}")
        print("===========================\n")

        return {
            "scorecard": result.get("final_scorecard", ""),
            "tags": final_tags,
            "status": eval_status,
        }
    except HTTPException:
        raise
    except Exception as exc:
        print(f"CRITICAL ERROR ({exc.__class__.__name__}): {exc}")
        raise _classify_backend_exception(exc)
