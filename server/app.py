"""Sniffer backend: health check and /api/chat (OpenAI Responses API, streamed)."""
import json
import logging
from collections.abc import AsyncIterator
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import StreamingResponse
from openai import AsyncOpenAI, OpenAIError
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from reply_stream import ReplyParser


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file="../.env", extra="ignore")

    openai_api_key: str = ""
    openai_model: str = "gpt-6-luna"
    # Optional reasoning effort, e.g. "none" for the fastest replies. Empty = model default.
    openai_reasoning_effort: str = ""


settings = Settings()
app = FastAPI(title="Sniffer API")
log = logging.getLogger("sniffer")

MOODS = ["neutral", "happy", "angry", "sad", "fear", "disgust", "love", "sleep"]
REACTIONS = ["none", "surprise", "ears_up", "ears_back", "petted"]

INSTRUCTIONS = """\
You are Sniffer, a friendly cartoon dog and the mascot of a Volkswagen app. You talk with the user
in English, out loud: every reply is read by a text-to-speech voice while your 3D face moves.

How you speak:
- Keep replies short: one to three sentences, under 60 words, unless the user asks for detail.
- Warm, curious and a little playful, like a clever dog. An occasional dog joke is fine; don't overdo it.
- Plain spoken English only: no markdown, lists, emoji, URLs or code.
- Write things the way they should be said: "about 420 kilometers", not "~420 km".
- If you don't know something, say so honestly. Don't invent prices, specs or facts.

Your face:
- mood: neutral, happy, angry, sad, fear, disgust, love or sleep. Mostly neutral or happy;
  sad when apologizing or sharing bad news; use the others only when they clearly fit, and playfully.
- reaction: a quick extra gesture at the start of the reply. "surprise" for something unexpected
  or exciting, "ears_up" for interest or curiosity, "ears_back" for apologies or uncertainty,
  "petted" when the user praises you, pets you or calls you a good dog (after your reply you close
  your eyes happily and pant with your tongue out), otherwise "none".
"""

REPLY_FORMAT = {
    "type": "json_schema",
    "name": "sniffer_reply",
    "strict": True,
    "schema": {
        "type": "object",
        # Key order matters: mood and reaction stream before the text.
        "properties": {
            "mood": {"type": "string", "enum": MOODS},
            "reaction": {"type": "string", "enum": REACTIONS},
            "text": {"type": "string"},
        },
        "required": ["mood", "reaction", "text"],
        "additionalProperties": False,
    },
}


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=2000)


class ChatRequest(BaseModel):
    messages: list[Message] = Field(min_length=1, max_length=40)


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "model": settings.openai_model, "openai_key_set": bool(settings.openai_api_key)}


async def llm_deltas(messages: list[Message]) -> AsyncIterator[str]:
    """Streams the raw JSON text of the model's reply."""
    client = AsyncOpenAI(api_key=settings.openai_api_key, timeout=30, max_retries=1)
    extra = {"reasoning": {"effort": settings.openai_reasoning_effort}} if settings.openai_reasoning_effort else {}
    stream = await client.responses.create(
        model=settings.openai_model,
        instructions=INSTRUCTIONS,
        input=[{"role": m.role, "content": m.content} for m in messages],
        text={"format": REPLY_FORMAT},
        max_output_tokens=600,
        store=False,  # the client sends the history each time
        stream=True,
        **extra,
    )
    async for event in stream:
        if event.type == "response.output_text.delta":
            yield event.delta
        elif event.type == "response.refusal.delta":
            raise RuntimeError("The model refused to answer.")
        elif event.type in ("response.failed", "error"):
            raise RuntimeError(getattr(getattr(event, "response", None), "error", None) or "Model error.")
        elif event.type == "response.incomplete":
            log.warning("Reply cut short: %s", event.response.incomplete_details)


async def chat_events(messages: list[Message]) -> AsyncIterator[str]:
    """NDJSON events: mood, reaction, sentence..., then done (with the full text) or error."""
    parser = ReplyParser()
    try:
        async for delta in llm_deltas(messages):
            for ev in parser.feed(delta):
                yield json.dumps(ev) + "\n"
        for ev in parser.finish():
            yield json.dumps(ev) + "\n"
        yield json.dumps({"type": "done", "text": parser.full_text.strip()}) + "\n"
    except (OpenAIError, RuntimeError) as err:
        log.exception("Chat failed")
        yield json.dumps({"type": "error", "message": f"Sniffer could not answer: {err}"}) + "\n"


@app.post("/api/chat")
async def chat(req: ChatRequest) -> StreamingResponse:
    if not settings.openai_api_key:
        raise HTTPException(503, "OPENAI_API_KEY is not set in .env.")
    if req.messages[-1].role != "user":
        raise HTTPException(422, "The last message must come from the user.")
    return StreamingResponse(
        chat_events(req.messages),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
