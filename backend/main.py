from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from fastapi.middleware.cors import CORSMiddleware
from graph import builder, extract_engagement_tags

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
@app.get("/health")
async def health_check():
    return {"status": "ok"}


class EvalRequest(BaseModel):
    text: str
    thread_id: str


@app.post("/evaluate")
async def evaluate_text(req: EvalRequest):
    try:
        print("\n=== INCOMING API REQUEST ===")

        # Compiles the StateGraph before invocation to prevent the 500 crash
        runner = builder.compile() if hasattr(builder, "compile") else builder
        result = runner.invoke({
            "academic_text": req.text,
            "critiques": [],
            "tags": [],
            "final_scorecard": "",
            "status": ""
        })
        print("LangGraph Scorecard Complete.")

        if result.get("status") == "rejected":
            final_tags = []
        else:
            final_tags = result.get("tags") or extract_engagement_tags(req.text)

        print(f"Final Tags sent to React: {final_tags}")
        print("===========================\n")

        return {
            "scorecard": result.get("final_scorecard", ""),
            "tags": final_tags
        }
    except Exception as e:
        print(f"CRITICAL ERROR: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))