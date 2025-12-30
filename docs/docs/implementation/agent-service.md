---
sidebar_position: 1
---

# Agent 서비스 구현

FastAPI 기반 Agent 서비스의 상세 구현 가이드입니다.

## 프로젝트 구조

```
agent-service/
├── app/
│   ├── __init__.py
│   ├── main.py              # FastAPI 앱 진입점
│   ├── config.py            # 설정 관리
│   ├── agent/
│   │   ├── __init__.py
│   │   ├── base.py          # Agent 기본 클래스
│   │   ├── executor.py      # 작업 실행기
│   │   └── memory.py        # 메모리 관리
│   ├── tools/
│   │   ├── __init__.py
│   │   ├── base.py          # Tool 기본 클래스
│   │   ├── web_search.py    # 웹 검색 도구
│   │   └── code_executor.py # 코드 실행 도구
│   ├── llm/
│   │   ├── __init__.py
│   │   ├── client.py        # LLM 클라이언트
│   │   └── prompts.py       # 프롬프트 템플릿
│   ├── api/
│   │   ├── __init__.py
│   │   ├── routes.py        # API 라우터
│   │   └── schemas.py       # Pydantic 스키마
│   └── middleware/
│       ├── __init__.py
│       ├── auth.py          # 인증 미들웨어
│       └── tracing.py       # 트레이싱 미들웨어
├── tests/
├── Dockerfile
├── pyproject.toml
└── docker-compose.yml
```

## 기본 Agent 클래스

```python
# app/agent/base.py
from abc import ABC, abstractmethod
from pydantic import BaseModel
from typing import Any, Optional
import uuid

class AgentConfig(BaseModel):
    agent_id: str = str(uuid.uuid4())
    name: str
    description: str
    model: str = "gpt-4"
    temperature: float = 0.7
    max_tokens: int = 4096
    system_prompt: Optional[str] = None

class AgentState(BaseModel):
    task_id: str
    status: str = "pending"
    input: dict = {}
    output: Optional[dict] = None
    messages: list[dict] = []
    tool_calls: list[dict] = []
    error: Optional[str] = None

class BaseAgent(ABC):
    def __init__(self, config: AgentConfig, llm_client, tools: list = None):
        self.config = config
        self.llm = llm_client
        self.tools = tools or []
        self.memory = []

    @abstractmethod
    async def execute(self, instruction: str, context: dict = None) -> dict:
        """Agent 작업 실행"""
        pass

    @abstractmethod
    async def execute_stream(self, instruction: str, context: dict = None):
        """스트리밍 실행"""
        pass

    def get_tool_definitions(self) -> list[dict]:
        """도구 정의 반환 (OpenAI function calling 형식)"""
        return [tool.to_openai_function() for tool in self.tools]

    async def call_tool(self, tool_name: str, arguments: dict) -> Any:
        """도구 호출"""
        for tool in self.tools:
            if tool.name == tool_name:
                return await tool.execute(**arguments)
        raise ValueError(f"Tool {tool_name} not found")
```

## ReAct Agent 구현

```python
# app/agent/executor.py
from .base import BaseAgent, AgentConfig, AgentState
import json

class ReActAgent(BaseAgent):
    """ReAct (Reasoning + Acting) 패턴 Agent"""

    async def execute(self, instruction: str, context: dict = None) -> dict:
        state = AgentState(
            task_id=str(uuid.uuid4()),
            status="running",
            input={"instruction": instruction, "context": context or {}}
        )

        messages = [
            {"role": "system", "content": self._get_system_prompt()},
            {"role": "user", "content": instruction}
        ]

        max_iterations = 10
        for _ in range(max_iterations):
            # LLM 호출
            response = await self.llm.chat(
                messages=messages,
                tools=self.get_tool_definitions(),
                temperature=self.config.temperature
            )

            message = response.choices[0].message

            # 도구 호출이 있는 경우
            if message.tool_calls:
                messages.append(message.model_dump())

                for tool_call in message.tool_calls:
                    tool_name = tool_call.function.name
                    arguments = json.loads(tool_call.function.arguments)

                    # 도구 실행
                    result = await self.call_tool(tool_name, arguments)

                    state.tool_calls.append({
                        "tool": tool_name,
                        "arguments": arguments,
                        "result": result
                    })

                    messages.append({
                        "role": "tool",
                        "tool_call_id": tool_call.id,
                        "content": json.dumps(result)
                    })
            else:
                # 최종 응답
                state.output = {"response": message.content}
                state.status = "completed"
                break

        state.messages = messages
        return state.model_dump()

    async def execute_stream(self, instruction: str, context: dict = None):
        """스트리밍 실행"""
        messages = [
            {"role": "system", "content": self._get_system_prompt()},
            {"role": "user", "content": instruction}
        ]

        async for chunk in self.llm.chat_stream(
            messages=messages,
            temperature=self.config.temperature
        ):
            if chunk.choices[0].delta.content:
                yield chunk.choices[0].delta.content

    def _get_system_prompt(self) -> str:
        base_prompt = self.config.system_prompt or f"""
You are {self.config.name}, {self.config.description}.

You have access to the following tools:
{self._format_tools()}

When you need to use a tool, use the function calling capability.
Think step by step and use tools when necessary to complete the task.
"""
        return base_prompt

    def _format_tools(self) -> str:
        return "\n".join([
            f"- {tool.name}: {tool.description}"
            for tool in self.tools
        ])
```

## Tool 구현

```python
# app/tools/base.py
from abc import ABC, abstractmethod
from pydantic import BaseModel
from typing import Any

class ToolParameter(BaseModel):
    name: str
    type: str
    description: str
    required: bool = True

class BaseTool(ABC):
    name: str
    description: str
    parameters: list[ToolParameter] = []

    @abstractmethod
    async def execute(self, **kwargs) -> Any:
        """도구 실행"""
        pass

    def to_openai_function(self) -> dict:
        """OpenAI function calling 형식으로 변환"""
        properties = {}
        required = []

        for param in self.parameters:
            properties[param.name] = {
                "type": param.type,
                "description": param.description
            }
            if param.required:
                required.append(param.name)

        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": {
                    "type": "object",
                    "properties": properties,
                    "required": required
                }
            }
        }
```

```python
# app/tools/web_search.py
from .base import BaseTool, ToolParameter
import httpx

class WebSearchTool(BaseTool):
    name = "web_search"
    description = "Search the web for information"
    parameters = [
        ToolParameter(
            name="query",
            type="string",
            description="The search query"
        ),
        ToolParameter(
            name="num_results",
            type="integer",
            description="Number of results to return",
            required=False
        )
    ]

    def __init__(self, api_key: str):
        self.api_key = api_key

    async def execute(self, query: str, num_results: int = 5) -> dict:
        async with httpx.AsyncClient() as client:
            response = await client.get(
                "https://api.search.example.com/search",
                params={"q": query, "num": num_results},
                headers={"Authorization": f"Bearer {self.api_key}"}
            )
            return response.json()
```

## FastAPI 앱 설정

```python
# app/main.py
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

from .config import settings
from .api.routes import router
from .agent.executor import ReActAgent
from .llm.client import LLMClient
from .tools.web_search import WebSearchTool

@asynccontextmanager
async def lifespan(app: FastAPI):
    # 시작시 초기화
    app.state.llm_client = LLMClient(
        api_key=settings.openai_api_key,
        model=settings.default_model
    )

    app.state.tools = [
        WebSearchTool(api_key=settings.search_api_key)
    ]

    app.state.agent = ReActAgent(
        config=settings.agent_config,
        llm_client=app.state.llm_client,
        tools=app.state.tools
    )

    yield

    # 종료시 정리
    await app.state.llm_client.close()

app = FastAPI(
    title=settings.agent_config.name,
    description=settings.agent_config.description,
    version="1.0.0",
    lifespan=lifespan
)

# CORS 설정
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"]
)

# OpenTelemetry 계측
FastAPIInstrumentor.instrument_app(app)

# 라우터 등록
app.include_router(router)
```

```python
# app/api/routes.py
from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from .schemas import TaskRequest, TaskResponse, HealthResponse

router = APIRouter()

@router.post("/execute", response_model=TaskResponse)
async def execute_task(request: Request, task: TaskRequest):
    """작업 실행 엔드포인트"""
    agent = request.app.state.agent
    result = await agent.execute(
        instruction=task.instruction,
        context=task.context
    )
    return TaskResponse(
        task_id=result["task_id"],
        status=result["status"],
        result=result.get("output", {}),
        metadata={"model": agent.config.model}
    )

@router.post("/execute/stream")
async def execute_stream(request: Request, task: TaskRequest):
    """스트리밍 실행 엔드포인트"""
    agent = request.app.state.agent

    async def generate():
        async for chunk in agent.execute_stream(
            instruction=task.instruction,
            context=task.context
        ):
            yield f"data: {chunk}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        generate(),
        media_type="text/event-stream"
    )

@router.get("/health", response_model=HealthResponse)
async def health_check(request: Request):
    """헬스체크 엔드포인트"""
    return HealthResponse(
        status="healthy",
        agent_id=request.app.state.agent.config.agent_id,
        agent_name=request.app.state.agent.config.name
    )

@router.get("/capabilities")
async def get_capabilities(request: Request):
    """Agent 기능 명세"""
    agent = request.app.state.agent
    return {
        "name": agent.config.name,
        "description": agent.config.description,
        "model": agent.config.model,
        "tools": [
            {"name": t.name, "description": t.description}
            for t in agent.tools
        ]
    }
```

## 설정 관리

```python
# app/config.py
from pydantic_settings import BaseSettings
from pydantic import Field
from .agent.base import AgentConfig

class Settings(BaseSettings):
    # API Keys
    openai_api_key: str = Field(..., env="OPENAI_API_KEY")
    search_api_key: str = Field("", env="SEARCH_API_KEY")

    # Model settings
    default_model: str = Field("gpt-4", env="DEFAULT_MODEL")

    # Service settings
    host: str = Field("0.0.0.0", env="HOST")
    port: int = Field(8080, env="PORT")

    # CORS
    allowed_origins: list[str] = Field(["*"], env="ALLOWED_ORIGINS")

    # Redis
    redis_url: str = Field("redis://localhost:6379", env="REDIS_URL")

    # Agent config
    @property
    def agent_config(self) -> AgentConfig:
        return AgentConfig(
            name="Research Agent",
            description="웹 검색 및 정보 수집 전문 Agent",
            model=self.default_model
        )

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"

settings = Settings()
```

## Dockerfile

```dockerfile
# Dockerfile
FROM python:3.12-slim

WORKDIR /app

# 의존성 설치
COPY pyproject.toml poetry.lock* ./
RUN pip install poetry && \
    poetry config virtualenvs.create false && \
    poetry install --no-dev --no-interaction

# 소스 복사
COPY app ./app

# 실행
EXPOSE 8080
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]
```

## pyproject.toml

```toml
[tool.poetry]
name = "agent-service"
version = "1.0.0"
description = "FastAPI-based Agent Service"

[tool.poetry.dependencies]
python = "^3.12"
fastapi = "^0.115.0"
uvicorn = {extras = ["standard"], version = "^0.32.0"}
pydantic = "^2.10.0"
pydantic-settings = "^2.6.0"
httpx = "^0.28.0"
openai = "^1.58.0"
redis = "^5.2.0"
opentelemetry-api = "^1.29.0"
opentelemetry-sdk = "^1.29.0"
opentelemetry-instrumentation-fastapi = "^0.50b0"

[tool.poetry.dev-dependencies]
pytest = "^8.3.0"
pytest-asyncio = "^0.24.0"
httpx = "^0.28.0"
```

## 테스트

```python
# tests/test_agent.py
import pytest
from httpx import AsyncClient
from app.main import app

@pytest.fixture
async def client():
    async with AsyncClient(app=app, base_url="http://test") as ac:
        yield ac

@pytest.mark.asyncio
async def test_health_check(client):
    response = await client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "healthy"

@pytest.mark.asyncio
async def test_execute_task(client):
    response = await client.post("/execute", json={
        "task_id": "test-1",
        "instruction": "Hello, what can you do?",
        "context": {}
    })
    assert response.status_code == 200
    assert response.json()["status"] == "completed"
```
