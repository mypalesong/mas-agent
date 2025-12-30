---
sidebar_position: 1
---

# Multi-Agent System 설계 가이드

MSA(Microservice Architecture) 기반의 Multi-Agent System 설계 및 구현 가이드입니다.

## 개요

이 가이드는 AI Agent를 독립적인 마이크로서비스로 배포하고 운영하기 위한 아키텍처 설계안을 제시합니다.

### 핵심 목표

- **독립적 배포**: 각 Agent를 독립적으로 배포하고 스케일링
- **느슨한 결합**: Agent 간 메시지 기반 통신으로 의존성 최소화
- **확장성**: 새로운 Agent를 쉽게 추가하고 통합
- **관찰 가능성**: 전체 시스템의 상태와 Agent 간 상호작용 모니터링

### 기술 스택

| 구성요소 | 기술 | 용도 |
|---------|------|------|
| Agent Runtime | **FastAPI** | 개별 Agent 서비스 |
| Orchestrator | **FastAPI + LangGraph** | Agent 조율 및 워크플로우 관리 |
| Message Broker | **Redis / NATS** | Agent 간 비동기 통신 |
| Service Mesh | **Kubernetes + Istio** | 서비스 디스커버리, 로드밸런싱 |
| Observability | **OpenTelemetry** | 분산 트레이싱, 메트릭 |

## 아키텍처 다이어그램

```
┌─────────────────────────────────────────────────────────────────┐
│                        API Gateway                               │
│                    (Kong / Traefik)                              │
└─────────────────────────┬───────────────────────────────────────┘
                          │
┌─────────────────────────▼───────────────────────────────────────┐
│                    Orchestrator Service                          │
│              (FastAPI + LangGraph/CrewAI)                        │
└───────┬─────────────────┬─────────────────┬─────────────────────┘
        │                 │                 │
        ▼                 ▼                 ▼
┌───────────────┐ ┌───────────────┐ ┌───────────────┐
│   Agent A     │ │   Agent B     │ │   Agent C     │
│   (FastAPI)   │ │   (FastAPI)   │ │   (FastAPI)   │
│               │ │               │ │               │
│ - LLM Client  │ │ - LLM Client  │ │ - LLM Client  │
│ - Tools       │ │ - Tools       │ │ - Tools       │
│ - Memory      │ │ - Memory      │ │ - Memory      │
└───────┬───────┘ └───────┬───────┘ └───────┬───────┘
        │                 │                 │
        └────────────┬────┴─────────────────┘
                     │
        ┌────────────▼────────────┐
        │    Message Broker       │
        │    (Redis / NATS)       │
        └────────────┬────────────┘
                     │
        ┌────────────▼────────────┐
        │   Shared Services       │
        │  - Vector DB (Qdrant)   │
        │  - State Store (Redis)  │
        │  - Model Registry       │
        └─────────────────────────┘
```

## 빠른 시작

### 1. 단일 Agent 실행

```bash
# Agent 서비스 생성 및 실행
uvicorn agent_service:app --host 0.0.0.0 --port 8001
```

### 2. Orchestrator 실행

```bash
# Orchestrator 서비스 실행
uvicorn orchestrator:app --host 0.0.0.0 --port 8000
```

### 3. Docker Compose로 전체 시스템 실행

```bash
docker-compose up -d
```

## 다음 단계

- [아키텍처 상세](./architecture/overview) - 전체 아키텍처 상세 설명
- [Agent 구현](./implementation/agent-service) - FastAPI Agent 서비스 구현
- [배포 가이드](./deployment/kubernetes) - Kubernetes 배포 가이드
