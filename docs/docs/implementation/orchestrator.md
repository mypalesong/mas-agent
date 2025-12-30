---
sidebar_position: 2
---

# Orchestrator 구현

Agent 간 협업을 조율하는 Orchestrator 서비스 구현 가이드입니다.

## 아키텍처 개요

```
┌─────────────────────────────────────────────────────────────────┐
│                        Orchestrator                              │
├──────────────┬──────────────┬──────────────┬───────────────────┤
│ API Gateway  │ Workflow     │ Agent        │ State             │
│ Layer        │ Engine       │ Registry     │ Manager           │
│              │ (LangGraph)  │              │                   │
└──────────────┴──────────────┴──────────────┴───────────────────┘
        │              │              │              │
        ▼              ▼              ▼              ▼
   Incoming        Execute        Discover       Persist
   Requests        Graphs         Agents         State
```

## 프로젝트 구조

```
orchestrator/
├── app/
│   ├── __init__.py
│   ├── main.py
│   ├── config.py
│   ├── workflow/
│   │   ├── __init__.py
│   │   ├── engine.py          # LangGraph 워크플로우 엔진
│   │   ├── nodes.py           # 워크플로우 노드 정의
│   │   └── graphs.py          # 사전 정의된 그래프
│   ├── registry/
│   │   ├── __init__.py
│   │   ├── agent_registry.py  # Agent 등록/관리
│   │   └── client.py          # Agent 클라이언트
│   ├── state/
│   │   ├── __init__.py
│   │   └── manager.py         # 상태 관리
│   └── api/
│       ├── __init__.py
│       ├── routes.py
│       └── schemas.py
├── tests/
├── Dockerfile
└── pyproject.toml
```

## Agent Registry

```python
# app/registry/agent_registry.py
from pydantic import BaseModel
from typing import Optional
import httpx
import asyncio

class AgentInfo(BaseModel):
    agent_id: str
    name: str
    endpoint: str
    capabilities: list[str]
    status: str = "unknown"
    last_health_check: Optional[float] = None

class AgentRegistry:
    def __init__(self, redis_client):
        self.redis = redis_client
        self.clients: dict[str, httpx.AsyncClient] = {}
        self._health_check_task = None

    async def register(self, agent: AgentInfo):
        """Agent 등록"""
        await self.redis.hset(
            "agents",
            agent.agent_id,
            agent.model_dump_json()
        )
        self.clients[agent.agent_id] = httpx.AsyncClient(
            base_url=agent.endpoint,
            timeout=30.0
        )

    async def unregister(self, agent_id: str):
        """Agent 등록 해제"""
        await self.redis.hdel("agents", agent_id)
        if client := self.clients.pop(agent_id, None):
            await client.aclose()

    async def get_agent(self, agent_id: str) -> Optional[AgentInfo]:
        """Agent 정보 조회"""
        data = await self.redis.hget("agents", agent_id)
        if data:
            return AgentInfo.model_validate_json(data)
        return None

    async def list_agents(self) -> list[AgentInfo]:
        """전체 Agent 목록"""
        agents_data = await self.redis.hgetall("agents")
        return [
            AgentInfo.model_validate_json(v)
            for v in agents_data.values()
        ]

    async def find_by_capability(self, capability: str) -> list[AgentInfo]:
        """기능별 Agent 검색"""
        agents = await self.list_agents()
        return [a for a in agents if capability in a.capabilities]

    async def execute(self, agent_id: str, task: dict) -> dict:
        """Agent에 작업 전달"""
        client = self.clients.get(agent_id)
        if not client:
            raise ValueError(f"Agent {agent_id} not found")

        response = await client.post("/execute", json=task)
        response.raise_for_status()
        return response.json()

    async def start_health_checks(self, interval: int = 30):
        """주기적 헬스체크 시작"""
        self._health_check_task = asyncio.create_task(
            self._health_check_loop(interval)
        )

    async def _health_check_loop(self, interval: int):
        while True:
            agents = await self.list_agents()
            for agent in agents:
                try:
                    client = self.clients.get(agent.agent_id)
                    if client:
                        response = await client.get("/health")
                        agent.status = "healthy" if response.status_code == 200 else "unhealthy"
                except Exception:
                    agent.status = "unhealthy"

                agent.last_health_check = time.time()
                await self.redis.hset(
                    "agents",
                    agent.agent_id,
                    agent.model_dump_json()
                )

            await asyncio.sleep(interval)
```

## LangGraph 워크플로우 엔진

```python
# app/workflow/engine.py
from langgraph.graph import StateGraph, END
from typing import TypedDict, Annotated
import operator

class WorkflowState(TypedDict):
    task: str
    context: dict
    results: Annotated[list, operator.add]
    current_step: str
    error: str | None

class WorkflowEngine:
    def __init__(self, agent_registry):
        self.registry = agent_registry
        self.graphs: dict[str, StateGraph] = {}

    def create_sequential_workflow(
        self,
        name: str,
        agents: list[str]
    ) -> StateGraph:
        """순차 실행 워크플로우 생성"""
        graph = StateGraph(WorkflowState)

        for i, agent_id in enumerate(agents):
            async def node(state: WorkflowState, aid=agent_id):
                result = await self.registry.execute(
                    aid,
                    {"instruction": state["task"], "context": state["context"]}
                )
                return {
                    "results": [result],
                    "context": {**state["context"], aid: result}
                }

            graph.add_node(agent_id, node)

            if i == 0:
                graph.set_entry_point(agent_id)
            else:
                graph.add_edge(agents[i-1], agent_id)

            if i == len(agents) - 1:
                graph.add_edge(agent_id, END)

        self.graphs[name] = graph.compile()
        return self.graphs[name]

    def create_parallel_workflow(
        self,
        name: str,
        agents: list[str],
        aggregator: str
    ) -> StateGraph:
        """병렬 실행 후 집계 워크플로우"""
        graph = StateGraph(WorkflowState)

        # 분기 노드
        async def fan_out(state: WorkflowState):
            tasks = []
            for agent_id in agents:
                task = self.registry.execute(
                    agent_id,
                    {"instruction": state["task"], "context": state["context"]}
                )
                tasks.append(task)
            results = await asyncio.gather(*tasks, return_exceptions=True)
            return {"results": results}

        graph.add_node("parallel", fan_out)

        # 집계 노드
        async def aggregate(state: WorkflowState):
            return await self.registry.execute(
                aggregator,
                {
                    "instruction": "Aggregate the following results",
                    "context": {"results": state["results"]}
                }
            )

        graph.add_node("aggregate", aggregate)

        graph.set_entry_point("parallel")
        graph.add_edge("parallel", "aggregate")
        graph.add_edge("aggregate", END)

        self.graphs[name] = graph.compile()
        return self.graphs[name]

    def create_conditional_workflow(
        self,
        name: str,
        router_agent: str,
        specialist_agents: dict[str, str]
    ) -> StateGraph:
        """조건부 라우팅 워크플로우"""
        graph = StateGraph(WorkflowState)

        # 라우터 노드
        async def router(state: WorkflowState):
            result = await self.registry.execute(
                router_agent,
                {
                    "instruction": f"Route this task: {state['task']}",
                    "context": {"options": list(specialist_agents.keys())}
                }
            )
            return {"current_step": result.get("route", "default")}

        graph.add_node("router", router)

        # 전문가 노드들
        for category, agent_id in specialist_agents.items():
            async def specialist(state: WorkflowState, aid=agent_id):
                return await self.registry.execute(
                    aid,
                    {"instruction": state["task"], "context": state["context"]}
                )
            graph.add_node(category, specialist)
            graph.add_edge(category, END)

        # 조건부 엣지
        def route_decision(state: WorkflowState):
            return state.get("current_step", "default")

        graph.set_entry_point("router")
        graph.add_conditional_edges(
            "router",
            route_decision,
            {k: k for k in specialist_agents.keys()}
        )

        self.graphs[name] = graph.compile()
        return self.graphs[name]

    async def execute(self, workflow_name: str, input_state: dict) -> dict:
        """워크플로우 실행"""
        if workflow_name not in self.graphs:
            raise ValueError(f"Workflow {workflow_name} not found")

        graph = self.graphs[workflow_name]
        result = await graph.ainvoke(input_state)
        return result
```

## 사전 정의 워크플로우

```python
# app/workflow/graphs.py

def create_research_workflow(engine: WorkflowEngine):
    """연구 워크플로우: 검색 -> 분석 -> 요약"""
    return engine.create_sequential_workflow(
        name="research",
        agents=["researcher", "analyst", "summarizer"]
    )

def create_code_review_workflow(engine: WorkflowEngine):
    """코드 리뷰 워크플로우: 병렬 분석 -> 종합"""
    return engine.create_parallel_workflow(
        name="code_review",
        agents=["security_reviewer", "performance_reviewer", "style_reviewer"],
        aggregator="review_aggregator"
    )

def create_support_workflow(engine: WorkflowEngine):
    """고객 지원 워크플로우: 분류 -> 전문가"""
    return engine.create_conditional_workflow(
        name="support",
        router_agent="classifier",
        specialist_agents={
            "technical": "tech_support_agent",
            "billing": "billing_agent",
            "general": "general_support_agent"
        }
    )
```

## API 엔드포인트

```python
# app/api/routes.py
from fastapi import APIRouter, Request, HTTPException
from .schemas import (
    WorkflowRequest, WorkflowResponse,
    AgentRegistration, AgentListResponse
)

router = APIRouter()

# Workflow 엔드포인트
@router.post("/workflows/{workflow_name}/execute")
async def execute_workflow(
    workflow_name: str,
    request: WorkflowRequest,
    req: Request
) -> WorkflowResponse:
    """워크플로우 실행"""
    engine = req.app.state.workflow_engine
    try:
        result = await engine.execute(
            workflow_name,
            {
                "task": request.task,
                "context": request.context,
                "results": []
            }
        )
        return WorkflowResponse(
            workflow_name=workflow_name,
            status="completed",
            results=result.get("results", [])
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/workflows")
async def list_workflows(req: Request):
    """사용 가능한 워크플로우 목록"""
    engine = req.app.state.workflow_engine
    return {"workflows": list(engine.graphs.keys())}

# Agent Registry 엔드포인트
@router.post("/agents/register")
async def register_agent(
    registration: AgentRegistration,
    req: Request
):
    """Agent 등록"""
    registry = req.app.state.agent_registry
    await registry.register(AgentInfo(**registration.model_dump()))
    return {"status": "registered"}

@router.delete("/agents/{agent_id}")
async def unregister_agent(agent_id: str, req: Request):
    """Agent 등록 해제"""
    registry = req.app.state.agent_registry
    await registry.unregister(agent_id)
    return {"status": "unregistered"}

@router.get("/agents", response_model=AgentListResponse)
async def list_agents(req: Request):
    """등록된 Agent 목록"""
    registry = req.app.state.agent_registry
    agents = await registry.list_agents()
    return AgentListResponse(agents=agents)

@router.get("/agents/{agent_id}/health")
async def agent_health(agent_id: str, req: Request):
    """Agent 상태 확인"""
    registry = req.app.state.agent_registry
    agent = await registry.get_agent(agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="Agent not found")
    return {"agent_id": agent_id, "status": agent.status}
```

## 메인 애플리케이션

```python
# app/main.py
from fastapi import FastAPI
from contextlib import asynccontextmanager
import redis.asyncio as redis

from .config import settings
from .api.routes import router
from .registry.agent_registry import AgentRegistry
from .workflow.engine import WorkflowEngine
from .workflow.graphs import (
    create_research_workflow,
    create_code_review_workflow,
    create_support_workflow
)

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Redis 연결
    redis_client = redis.from_url(settings.redis_url)
    app.state.redis = redis_client

    # Agent Registry 초기화
    registry = AgentRegistry(redis_client)
    await registry.start_health_checks()
    app.state.agent_registry = registry

    # Workflow Engine 초기화
    engine = WorkflowEngine(registry)
    create_research_workflow(engine)
    create_code_review_workflow(engine)
    create_support_workflow(engine)
    app.state.workflow_engine = engine

    yield

    # 정리
    await redis_client.close()

app = FastAPI(
    title="Multi-Agent Orchestrator",
    description="Agent 협업 조율 서비스",
    version="1.0.0",
    lifespan=lifespan
)

app.include_router(router)

@app.get("/health")
async def health():
    return {"status": "healthy", "service": "orchestrator"}
```

## 동적 워크플로우 생성

```python
# app/api/schemas.py
from pydantic import BaseModel

class DynamicWorkflowDefinition(BaseModel):
    name: str
    type: str  # "sequential", "parallel", "conditional"
    agents: list[str]
    aggregator: str | None = None
    router: str | None = None
    routes: dict[str, str] | None = None

# app/api/routes.py
@router.post("/workflows")
async def create_workflow(
    definition: DynamicWorkflowDefinition,
    req: Request
):
    """동적 워크플로우 생성"""
    engine = req.app.state.workflow_engine

    if definition.type == "sequential":
        engine.create_sequential_workflow(
            definition.name,
            definition.agents
        )
    elif definition.type == "parallel":
        if not definition.aggregator:
            raise HTTPException(400, "aggregator required for parallel workflow")
        engine.create_parallel_workflow(
            definition.name,
            definition.agents,
            definition.aggregator
        )
    elif definition.type == "conditional":
        if not definition.router or not definition.routes:
            raise HTTPException(400, "router and routes required")
        engine.create_conditional_workflow(
            definition.name,
            definition.router,
            definition.routes
        )

    return {"status": "created", "workflow": definition.name}
```
