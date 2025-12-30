---
sidebar_position: 2
---

# Docker Compose 로컬 개발

로컬 개발 환경을 위한 Docker Compose 설정입니다.

## 전체 구성

```yaml
# docker-compose.yml
version: "3.9"

services:
  # ============================================
  # Infrastructure Services
  # ============================================
  redis:
    image: redis:7-alpine
    ports:
      - "6379:6379"
    volumes:
      - redis-data:/data
    command: redis-server --appendonly yes
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 5

  qdrant:
    image: qdrant/qdrant:latest
    ports:
      - "6333:6333"
      - "6334:6334"
    volumes:
      - qdrant-data:/qdrant/storage
    environment:
      - QDRANT__SERVICE__GRPC_PORT=6334

  nats:
    image: nats:2.10-alpine
    ports:
      - "4222:4222"
      - "8222:8222"
    command:
      - "--jetstream"
      - "--store_dir=/data"
      - "--http_port=8222"
    volumes:
      - nats-data:/data

  # ============================================
  # Orchestrator
  # ============================================
  orchestrator:
    build:
      context: ./orchestrator
      dockerfile: Dockerfile
    ports:
      - "8000:8080"
    environment:
      - REDIS_URL=redis://redis:6379
      - NATS_URL=nats://nats:4222
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - LOG_LEVEL=DEBUG
    depends_on:
      redis:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8080/health"]
      interval: 10s
      timeout: 5s
      retries: 3

  # ============================================
  # Agent Services
  # ============================================
  research-agent:
    build:
      context: ./agents/research
      dockerfile: Dockerfile
    ports:
      - "8001:8080"
    environment:
      - AGENT_ID=research-agent-1
      - AGENT_NAME=Research Agent
      - REDIS_URL=redis://redis:6379
      - QDRANT_URL=http://qdrant:6333
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - ORCHESTRATOR_URL=http://orchestrator:8080
      - LOG_LEVEL=DEBUG
    depends_on:
      - redis
      - qdrant
      - orchestrator
    deploy:
      replicas: 2

  writer-agent:
    build:
      context: ./agents/writer
      dockerfile: Dockerfile
    ports:
      - "8002:8080"
    environment:
      - AGENT_ID=writer-agent-1
      - AGENT_NAME=Writer Agent
      - REDIS_URL=redis://redis:6379
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - ORCHESTRATOR_URL=http://orchestrator:8080
    depends_on:
      - redis
      - orchestrator

  reviewer-agent:
    build:
      context: ./agents/reviewer
      dockerfile: Dockerfile
    ports:
      - "8003:8080"
    environment:
      - AGENT_ID=reviewer-agent-1
      - AGENT_NAME=Reviewer Agent
      - REDIS_URL=redis://redis:6379
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - ORCHESTRATOR_URL=http://orchestrator:8080
    depends_on:
      - redis
      - orchestrator

  code-agent:
    build:
      context: ./agents/code
      dockerfile: Dockerfile
    ports:
      - "8004:8080"
    environment:
      - AGENT_ID=code-agent-1
      - AGENT_NAME=Code Agent
      - REDIS_URL=redis://redis:6379
      - OPENAI_API_KEY=${OPENAI_API_KEY}
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}
    depends_on:
      - redis
      - orchestrator
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock  # 코드 실행용

  # ============================================
  # Monitoring
  # ============================================
  prometheus:
    image: prom/prometheus:latest
    ports:
      - "9090:9090"
    volumes:
      - ./monitoring/prometheus.yml:/etc/prometheus/prometheus.yml
      - prometheus-data:/prometheus
    command:
      - '--config.file=/etc/prometheus/prometheus.yml'
      - '--storage.tsdb.path=/prometheus'

  grafana:
    image: grafana/grafana:latest
    ports:
      - "3001:3000"
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=admin
      - GF_USERS_ALLOW_SIGN_UP=false
    volumes:
      - grafana-data:/var/lib/grafana
      - ./monitoring/grafana/dashboards:/etc/grafana/provisioning/dashboards
      - ./monitoring/grafana/datasources:/etc/grafana/provisioning/datasources
    depends_on:
      - prometheus

  jaeger:
    image: jaegertracing/all-in-one:latest
    ports:
      - "16686:16686"  # UI
      - "4317:4317"    # OTLP gRPC
      - "4318:4318"    # OTLP HTTP
    environment:
      - COLLECTOR_OTLP_ENABLED=true

volumes:
  redis-data:
  qdrant-data:
  nats-data:
  prometheus-data:
  grafana-data:

networks:
  default:
    name: agent-network
```

## 개발 편의 설정

```yaml
# docker-compose.override.yml
version: "3.9"

services:
  orchestrator:
    build:
      target: development
    volumes:
      - ./orchestrator/app:/app/app
    command: uvicorn app.main:app --host 0.0.0.0 --port 8080 --reload

  research-agent:
    build:
      target: development
    volumes:
      - ./agents/research/app:/app/app
    command: uvicorn app.main:app --host 0.0.0.0 --port 8080 --reload

  writer-agent:
    build:
      target: development
    volumes:
      - ./agents/writer/app:/app/app
    command: uvicorn app.main:app --host 0.0.0.0 --port 8080 --reload
```

## 멀티스테이지 Dockerfile

```dockerfile
# Dockerfile (공통 템플릿)
FROM python:3.12-slim as base

WORKDIR /app

# 의존성 레이어
COPY pyproject.toml poetry.lock* ./
RUN pip install poetry && \
    poetry config virtualenvs.create false

# 개발 스테이지
FROM base as development
RUN poetry install --with dev
COPY app ./app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080", "--reload"]

# 프로덕션 빌드 스테이지
FROM base as builder
RUN poetry install --only main
COPY app ./app

# 프로덕션 스테이지
FROM python:3.12-slim as production
WORKDIR /app

COPY --from=builder /usr/local/lib/python3.12/site-packages /usr/local/lib/python3.12/site-packages
COPY --from=builder /app/app ./app

# 비루트 사용자
RUN useradd -m appuser && chown -R appuser:appuser /app
USER appuser

EXPOSE 8080
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]
```

## Prometheus 설정

```yaml
# monitoring/prometheus.yml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

scrape_configs:
  - job_name: 'orchestrator'
    static_configs:
      - targets: ['orchestrator:8080']
    metrics_path: /metrics

  - job_name: 'agents'
    static_configs:
      - targets:
          - 'research-agent:8080'
          - 'writer-agent:8080'
          - 'reviewer-agent:8080'
          - 'code-agent:8080'
    metrics_path: /metrics

  - job_name: 'redis'
    static_configs:
      - targets: ['redis:6379']
```

## 사용 명령어

```bash
# 전체 서비스 시작
docker-compose up -d

# 특정 서비스만 시작
docker-compose up -d orchestrator research-agent

# 로그 확인
docker-compose logs -f orchestrator
docker-compose logs -f research-agent

# 서비스 재시작
docker-compose restart research-agent

# 스케일 조정
docker-compose up -d --scale research-agent=3

# 서비스 상태 확인
docker-compose ps

# 전체 종료 및 정리
docker-compose down -v
```

## Makefile

```makefile
# Makefile
.PHONY: up down logs test build

up:
	docker-compose up -d

down:
	docker-compose down

logs:
	docker-compose logs -f

logs-orchestrator:
	docker-compose logs -f orchestrator

logs-agents:
	docker-compose logs -f research-agent writer-agent reviewer-agent

build:
	docker-compose build

rebuild:
	docker-compose build --no-cache

test:
	docker-compose exec orchestrator pytest
	docker-compose exec research-agent pytest

shell-orchestrator:
	docker-compose exec orchestrator /bin/bash

redis-cli:
	docker-compose exec redis redis-cli

clean:
	docker-compose down -v --remove-orphans
	docker system prune -f
```

## 환경변수 파일

```bash
# .env
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
COMPOSE_PROJECT_NAME=mas

# Redis
REDIS_PASSWORD=your-redis-password

# Grafana
GF_ADMIN_PASSWORD=admin123
```

## 테스트 실행

```bash
# 통합 테스트 실행
docker-compose -f docker-compose.yml -f docker-compose.test.yml up --abort-on-container-exit

# docker-compose.test.yml
version: "3.9"

services:
  integration-tests:
    build:
      context: ./tests
      dockerfile: Dockerfile
    environment:
      - ORCHESTRATOR_URL=http://orchestrator:8080
      - RESEARCH_AGENT_URL=http://research-agent:8080
    depends_on:
      orchestrator:
        condition: service_healthy
      research-agent:
        condition: service_started
    command: pytest tests/ -v --tb=short
```
