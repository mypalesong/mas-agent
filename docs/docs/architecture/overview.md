---
sidebar_position: 1
---

# 아키텍처 개요

## 설계 원칙

### 1. Agent as a Service (AaaS)

각 Agent는 독립적인 마이크로서비스로 설계됩니다:

- **독립 배포**: 각 Agent는 자체 Docker 컨테이너로 배포
- **독립 스케일링**: 부하에 따라 개별 Agent 인스턴스 수 조절
- **기술 독립성**: Agent마다 다른 LLM, 도구, 메모리 구현 가능

### 2. 통신 패턴

```
┌──────────────────────────────────────────────────────────────┐
│                    Communication Patterns                      │
├──────────────────┬──────────────────┬────────────────────────┤
│   Synchronous    │   Asynchronous   │     Event-Driven       │
│   (REST/gRPC)    │   (Message Q)    │     (Pub/Sub)          │
├──────────────────┼──────────────────┼────────────────────────┤
│ - 요청/응답       │ - 작업 큐        │ - 이벤트 브로드캐스트    │
│ - 실시간 결과     │ - 장시간 작업     │ - Agent 상태 변경       │
│ - 낮은 레이턴시   │ - 재시도 가능     │ - 느슨한 결합          │
└──────────────────┴──────────────────┴────────────────────────┘
```

## 핵심 컴포넌트

### Orchestrator (오케스트레이터)

Agent 간 협업을 조율하는 중앙 서비스입니다.

```python
from fastapi import FastAPI
from langgraph.graph import StateGraph

app = FastAPI(title="Orchestrator")

# Agent 연결 관리
class AgentRegistry:
    def __init__(self):
        self.agents: dict[str, AgentClient] = {}

    async def register(self, agent_id: str, endpoint: str):
        self.agents[agent_id] = AgentClient(endpoint)

    async def invoke(self, agent_id: str, task: Task) -> Result:
        return await self.agents[agent_id].execute(task)

# 워크플로우 정의
def create_workflow():
    graph = StateGraph(AgentState)

    graph.add_node("researcher", researcher_agent)
    graph.add_node("writer", writer_agent)
    graph.add_node("reviewer", reviewer_agent)

    graph.add_edge("researcher", "writer")
    graph.add_edge("writer", "reviewer")
    graph.add_conditional_edges(
        "reviewer",
        should_revise,
        {"revise": "writer", "complete": END}
    )

    return graph.compile()
```

### Agent Service (에이전트 서비스)

각 Agent는 표준화된 인터페이스를 제공합니다.

```python
from fastapi import FastAPI
from pydantic import BaseModel

app = FastAPI(title="Research Agent")

class AgentConfig(BaseModel):
    model: str = "gpt-4"
    temperature: float = 0.7
    tools: list[str] = []

class TaskRequest(BaseModel):
    task_id: str
    instruction: str
    context: dict = {}

class TaskResponse(BaseModel):
    task_id: str
    status: str
    result: dict
    metadata: dict

@app.post("/execute")
async def execute_task(request: TaskRequest) -> TaskResponse:
    """Agent 작업 실행 엔드포인트"""
    result = await agent.run(request.instruction, request.context)
    return TaskResponse(
        task_id=request.task_id,
        status="completed",
        result=result,
        metadata={"model": config.model}
    )

@app.get("/health")
async def health_check():
    return {"status": "healthy", "agent": "research"}

@app.get("/capabilities")
async def get_capabilities():
    return {
        "name": "Research Agent",
        "description": "웹 검색 및 정보 수집 전문",
        "tools": ["web_search", "document_reader"],
        "input_schema": TaskRequest.schema(),
        "output_schema": TaskResponse.schema()
    }
```

### Message Broker (메시지 브로커)

Agent 간 비동기 통신을 담당합니다.

```python
import redis.asyncio as redis
from fastapi import FastAPI

app = FastAPI()
redis_client = redis.from_url("redis://localhost:6379")

# 작업 발행
async def publish_task(agent_id: str, task: dict):
    await redis_client.xadd(
        f"agent:{agent_id}:tasks",
        {"task": json.dumps(task)}
    )

# 결과 구독
async def subscribe_results(task_id: str):
    pubsub = redis_client.pubsub()
    await pubsub.subscribe(f"results:{task_id}")
    async for message in pubsub.listen():
        if message["type"] == "message":
            return json.loads(message["data"])
```

## 데이터 흐름

### 동기 요청 흐름

```
Client ──▶ API Gateway ──▶ Orchestrator ──▶ Agent A ──▶ Agent B
   ◀────────────────────────────────────────────────────────┘
                         Response
```

### 비동기 작업 흐름

```
┌─────────┐    ┌──────────────┐    ┌─────────────┐    ┌─────────┐
│ Client  │───▶│ Orchestrator │───▶│ Task Queue  │───▶│ Agent   │
└─────────┘    └──────────────┘    └─────────────┘    └────┬────┘
                                                           │
┌─────────┐    ┌──────────────┐    ┌─────────────┐         │
│ Client  │◀───│   Webhook    │◀───│Result Queue │◀────────┘
└─────────┘    └──────────────┘    └─────────────┘
```

## 서비스 디스커버리

### Consul 기반 서비스 등록

```python
import consul

class ServiceRegistry:
    def __init__(self, consul_host: str):
        self.consul = consul.Consul(host=consul_host)

    def register(self, service_name: str, port: int):
        self.consul.agent.service.register(
            name=service_name,
            service_id=f"{service_name}-{uuid.uuid4()}",
            port=port,
            check=consul.Check.http(
                f"http://localhost:{port}/health",
                interval="10s"
            )
        )

    def discover(self, service_name: str) -> list[str]:
        _, services = self.consul.health.service(service_name, passing=True)
        return [
            f"{s['Service']['Address']}:{s['Service']['Port']}"
            for s in services
        ]
```

### Kubernetes 기반 서비스 디스커버리

```yaml
apiVersion: v1
kind: Service
metadata:
  name: research-agent
spec:
  selector:
    app: research-agent
  ports:
    - port: 8080
      targetPort: 8080
  type: ClusterIP
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: research-agent
spec:
  replicas: 3
  selector:
    matchLabels:
      app: research-agent
  template:
    metadata:
      labels:
        app: research-agent
    spec:
      containers:
        - name: agent
          image: research-agent:latest
          ports:
            - containerPort: 8080
          env:
            - name: REDIS_URL
              value: "redis://redis:6379"
```

## 상태 관리

### Agent 상태 저장소

```python
from redis import asyncio as aioredis

class AgentStateStore:
    def __init__(self, redis_url: str):
        self.redis = aioredis.from_url(redis_url)

    async def save_state(self, agent_id: str, state: dict):
        await self.redis.hset(
            f"agent:{agent_id}:state",
            mapping=state
        )

    async def load_state(self, agent_id: str) -> dict:
        return await self.redis.hgetall(f"agent:{agent_id}:state")

    async def save_memory(self, agent_id: str, memory: list[dict]):
        await self.redis.lpush(
            f"agent:{agent_id}:memory",
            *[json.dumps(m) for m in memory]
        )
```

## 다음 단계

- [Agent 구현 가이드](../implementation/agent-service) - 상세 구현 방법
- [통신 패턴](./communication) - Agent 간 통신 상세
- [보안 설정](./security) - 인증 및 권한 관리
