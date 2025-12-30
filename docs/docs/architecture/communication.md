---
sidebar_position: 2
---

# 통신 패턴

Agent 간 효율적인 통신을 위한 다양한 패턴을 설명합니다.

## REST API 기반 동기 통신

### 표준 Agent API 인터페이스

```python
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import Optional
import httpx

class AgentMessage(BaseModel):
    sender: str
    recipient: str
    content: dict
    correlation_id: str
    timestamp: float

class AgentClient:
    def __init__(self, base_url: str):
        self.base_url = base_url
        self.client = httpx.AsyncClient(timeout=30.0)

    async def send_message(self, message: AgentMessage) -> dict:
        response = await self.client.post(
            f"{self.base_url}/messages",
            json=message.model_dump()
        )
        response.raise_for_status()
        return response.json()

    async def execute_task(self, task: dict) -> dict:
        response = await self.client.post(
            f"{self.base_url}/execute",
            json=task
        )
        return response.json()

    async def get_status(self) -> dict:
        response = await self.client.get(f"{self.base_url}/status")
        return response.json()
```

### Circuit Breaker 패턴

```python
from circuitbreaker import circuit
import httpx

class ResilientAgentClient:
    def __init__(self, base_url: str):
        self.base_url = base_url
        self.client = httpx.AsyncClient()

    @circuit(failure_threshold=5, recovery_timeout=30)
    async def execute_with_retry(self, task: dict) -> dict:
        """
        Circuit Breaker로 보호된 실행
        - 5번 연속 실패시 회로 차단
        - 30초 후 재시도
        """
        for attempt in range(3):
            try:
                response = await self.client.post(
                    f"{self.base_url}/execute",
                    json=task,
                    timeout=30.0
                )
                response.raise_for_status()
                return response.json()
            except httpx.RequestError as e:
                if attempt == 2:
                    raise
                await asyncio.sleep(2 ** attempt)  # 지수 백오프
```

## 메시지 큐 기반 비동기 통신

### Redis Streams 구현

```python
import redis.asyncio as redis
import json
from typing import AsyncGenerator

class MessageQueue:
    def __init__(self, redis_url: str):
        self.redis = redis.from_url(redis_url)

    async def publish(self, stream: str, message: dict) -> str:
        """메시지 발행"""
        message_id = await self.redis.xadd(
            stream,
            {"data": json.dumps(message)}
        )
        return message_id

    async def consume(
        self,
        stream: str,
        consumer_group: str,
        consumer_name: str
    ) -> AsyncGenerator[dict, None]:
        """메시지 소비 (Consumer Group 사용)"""
        # Consumer Group 생성 (없으면)
        try:
            await self.redis.xgroup_create(
                stream, consumer_group, id="0", mkstream=True
            )
        except redis.ResponseError:
            pass  # 이미 존재함

        while True:
            messages = await self.redis.xreadgroup(
                groupname=consumer_group,
                consumername=consumer_name,
                streams={stream: ">"},
                count=10,
                block=5000
            )
            for stream_name, stream_messages in messages:
                for msg_id, msg_data in stream_messages:
                    yield json.loads(msg_data[b"data"])
                    await self.redis.xack(stream, consumer_group, msg_id)

# 사용 예시
queue = MessageQueue("redis://localhost:6379")

# Producer (Orchestrator)
await queue.publish("agent:research:tasks", {
    "task_id": "task-123",
    "instruction": "웹에서 AI 트렌드 조사",
    "context": {}
})

# Consumer (Agent)
async for task in queue.consume(
    "agent:research:tasks",
    "research-agents",
    "agent-1"
):
    result = await process_task(task)
    await queue.publish("results", result)
```

### NATS JetStream 구현

```python
import nats
from nats.js import JetStreamContext

class NATSMessageBroker:
    def __init__(self):
        self.nc = None
        self.js = None

    async def connect(self, servers: list[str]):
        self.nc = await nats.connect(servers=servers)
        self.js = self.nc.jetstream()

        # 스트림 생성
        await self.js.add_stream(
            name="AGENTS",
            subjects=["agents.*"],
            retention="workqueue"
        )

    async def publish(self, agent_id: str, message: dict):
        await self.js.publish(
            f"agents.{agent_id}",
            json.dumps(message).encode()
        )

    async def subscribe(self, agent_id: str, handler):
        """Pull 기반 구독"""
        psub = await self.js.pull_subscribe(
            f"agents.{agent_id}",
            durable=f"{agent_id}-consumer"
        )
        while True:
            messages = await psub.fetch(batch=10, timeout=5)
            for msg in messages:
                await handler(json.loads(msg.data))
                await msg.ack()
```

## gRPC 기반 고성능 통신

### Proto 정의

```protobuf
// agent.proto
syntax = "proto3";

package agent;

service AgentService {
    // 단일 작업 실행
    rpc Execute(TaskRequest) returns (TaskResponse);

    // 스트리밍 작업 실행
    rpc ExecuteStream(TaskRequest) returns (stream TaskChunk);

    // 양방향 스트리밍
    rpc Chat(stream ChatMessage) returns (stream ChatMessage);
}

message TaskRequest {
    string task_id = 1;
    string instruction = 2;
    map<string, string> context = 3;
}

message TaskResponse {
    string task_id = 1;
    string status = 2;
    string result = 3;
    map<string, string> metadata = 4;
}

message TaskChunk {
    string task_id = 1;
    string chunk = 2;
    bool is_final = 3;
}

message ChatMessage {
    string role = 1;
    string content = 2;
    int64 timestamp = 3;
}
```

### gRPC 서버 구현

```python
import grpc
from concurrent import futures
import agent_pb2
import agent_pb2_grpc

class AgentServicer(agent_pb2_grpc.AgentServiceServicer):
    def __init__(self, agent):
        self.agent = agent

    async def Execute(self, request, context):
        result = await self.agent.run(
            request.instruction,
            dict(request.context)
        )
        return agent_pb2.TaskResponse(
            task_id=request.task_id,
            status="completed",
            result=json.dumps(result)
        )

    async def ExecuteStream(self, request, context):
        """스트리밍 응답"""
        async for chunk in self.agent.run_stream(request.instruction):
            yield agent_pb2.TaskChunk(
                task_id=request.task_id,
                chunk=chunk,
                is_final=False
            )
        yield agent_pb2.TaskChunk(
            task_id=request.task_id,
            chunk="",
            is_final=True
        )

async def serve():
    server = grpc.aio.server(futures.ThreadPoolExecutor(max_workers=10))
    agent_pb2_grpc.add_AgentServiceServicer_to_server(
        AgentServicer(agent), server
    )
    server.add_insecure_port("[::]:50051")
    await server.start()
    await server.wait_for_termination()
```

## Event-Driven 아키텍처

### 이벤트 정의

```python
from pydantic import BaseModel
from datetime import datetime
from enum import Enum

class EventType(str, Enum):
    AGENT_STARTED = "agent.started"
    AGENT_STOPPED = "agent.stopped"
    TASK_RECEIVED = "task.received"
    TASK_STARTED = "task.started"
    TASK_COMPLETED = "task.completed"
    TASK_FAILED = "task.failed"

class AgentEvent(BaseModel):
    event_type: EventType
    agent_id: str
    timestamp: datetime
    payload: dict

class EventBus:
    def __init__(self, redis_client):
        self.redis = redis_client
        self.handlers: dict[EventType, list] = {}

    async def publish(self, event: AgentEvent):
        await self.redis.publish(
            f"events:{event.event_type.value}",
            event.model_dump_json()
        )

    def subscribe(self, event_type: EventType):
        def decorator(handler):
            if event_type not in self.handlers:
                self.handlers[event_type] = []
            self.handlers[event_type].append(handler)
            return handler
        return decorator

    async def start_listening(self):
        pubsub = self.redis.pubsub()
        patterns = [f"events:{e.value}" for e in EventType]
        await pubsub.psubscribe(*patterns)

        async for message in pubsub.listen():
            if message["type"] == "pmessage":
                event = AgentEvent.model_validate_json(message["data"])
                for handler in self.handlers.get(event.event_type, []):
                    await handler(event)
```

### 이벤트 핸들러 예시

```python
event_bus = EventBus(redis_client)

@event_bus.subscribe(EventType.TASK_COMPLETED)
async def on_task_completed(event: AgentEvent):
    """작업 완료시 후속 처리"""
    task_id = event.payload["task_id"]
    result = event.payload["result"]

    # 메트릭 기록
    await metrics.record_task_completion(
        agent_id=event.agent_id,
        duration=event.payload["duration"]
    )

    # 다음 Agent에게 결과 전달
    if next_agent := get_next_agent(task_id):
        await orchestrator.dispatch(next_agent, result)

@event_bus.subscribe(EventType.TASK_FAILED)
async def on_task_failed(event: AgentEvent):
    """작업 실패시 재시도 또는 알림"""
    retry_count = event.payload.get("retry_count", 0)

    if retry_count < 3:
        await queue.publish(
            f"agent:{event.agent_id}:tasks",
            {**event.payload, "retry_count": retry_count + 1}
        )
    else:
        await alerting.send_alert(
            f"Task {event.payload['task_id']} failed after 3 retries"
        )
```

## 통신 패턴 선택 가이드

| 요구사항 | 권장 패턴 | 이유 |
|---------|----------|------|
| 즉각적인 응답 필요 | REST/gRPC | 낮은 레이턴시 |
| 장시간 작업 | Message Queue | 비동기 처리, 재시도 가능 |
| 실시간 스트리밍 | gRPC Streaming / WebSocket | 청크 단위 전송 |
| 느슨한 결합 | Event-Driven | Agent 독립성 유지 |
| 높은 처리량 | gRPC + Message Queue | 효율적인 직렬화 + 버퍼링 |
