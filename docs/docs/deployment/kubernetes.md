---
sidebar_position: 1
---

# Kubernetes 배포

Multi-Agent System을 Kubernetes에 배포하는 가이드입니다.

## 클러스터 구조

```
┌─────────────────────────────────────────────────────────────────┐
│                     Kubernetes Cluster                           │
├─────────────────────────────────────────────────────────────────┤
│  ┌──────────────────────────────────────────────────────────┐   │
│  │                    agents namespace                       │   │
│  │  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐         │   │
│  │  │ Orchestrator│ │ Research    │ │ Writer      │         │   │
│  │  │ (3 replicas)│ │ Agent (3)   │ │ Agent (2)   │         │   │
│  │  └─────────────┘ └─────────────┘ └─────────────┘         │   │
│  └──────────────────────────────────────────────────────────┘   │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐   │
│  │                   infra namespace                         │   │
│  │  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐         │   │
│  │  │ Redis       │ │ Qdrant      │ │ NATS        │         │   │
│  │  │ (Sentinel)  │ │ (Vector DB) │ │ (JetStream) │         │   │
│  │  └─────────────┘ └─────────────┘ └─────────────┘         │   │
│  └──────────────────────────────────────────────────────────┘   │
│                                                                  │
│  ┌──────────────────────────────────────────────────────────┐   │
│  │                   monitoring namespace                    │   │
│  │  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐         │   │
│  │  │ Prometheus  │ │ Grafana     │ │ Jaeger      │         │   │
│  │  │             │ │             │ │             │         │   │
│  │  └─────────────┘ └─────────────┘ └─────────────┘         │   │
│  └──────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────┘
```

## 네임스페이스 설정

```yaml
# namespaces.yaml
apiVersion: v1
kind: Namespace
metadata:
  name: agents
  labels:
    name: agents
---
apiVersion: v1
kind: Namespace
metadata:
  name: infra
  labels:
    name: infra
---
apiVersion: v1
kind: Namespace
metadata:
  name: monitoring
  labels:
    name: monitoring
```

## ConfigMap & Secrets

```yaml
# config.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: agent-config
  namespace: agents
data:
  DEFAULT_MODEL: "gpt-4"
  LOG_LEVEL: "INFO"
  REDIS_URL: "redis://redis.infra.svc.cluster.local:6379"
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-collector.monitoring:4317"
---
apiVersion: v1
kind: Secret
metadata:
  name: agent-secrets
  namespace: agents
type: Opaque
stringData:
  OPENAI_API_KEY: "${OPENAI_API_KEY}"
  ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}"
```

## Agent 서비스 배포

```yaml
# research-agent.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: research-agent
  namespace: agents
  labels:
    app: research-agent
    agent-type: specialist
spec:
  replicas: 3
  selector:
    matchLabels:
      app: research-agent
  template:
    metadata:
      labels:
        app: research-agent
        agent-type: specialist
      annotations:
        prometheus.io/scrape: "true"
        prometheus.io/port: "8080"
        prometheus.io/path: "/metrics"
    spec:
      serviceAccountName: agent-sa
      containers:
        - name: agent
          image: ghcr.io/myorg/research-agent:latest
          ports:
            - containerPort: 8080
              name: http
          envFrom:
            - configMapRef:
                name: agent-config
            - secretRef:
                name: agent-secrets
          env:
            - name: AGENT_ID
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
          resources:
            requests:
              memory: "512Mi"
              cpu: "250m"
            limits:
              memory: "1Gi"
              cpu: "500m"
          livenessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 10
            periodSeconds: 30
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 5
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: research-agent
  namespace: agents
spec:
  selector:
    app: research-agent
  ports:
    - port: 8080
      targetPort: 8080
  type: ClusterIP
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: research-agent-hpa
  namespace: agents
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: research-agent
  minReplicas: 2
  maxReplicas: 10
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: 70
    - type: Resource
      resource:
        name: memory
        target:
          type: Utilization
          averageUtilization: 80
```

## Orchestrator 배포

```yaml
# orchestrator.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orchestrator
  namespace: agents
  labels:
    app: orchestrator
spec:
  replicas: 3
  selector:
    matchLabels:
      app: orchestrator
  template:
    metadata:
      labels:
        app: orchestrator
    spec:
      serviceAccountName: orchestrator-sa
      containers:
        - name: orchestrator
          image: ghcr.io/myorg/orchestrator:latest
          ports:
            - containerPort: 8080
              name: http
            - containerPort: 50051
              name: grpc
          envFrom:
            - configMapRef:
                name: agent-config
            - secretRef:
                name: agent-secrets
          resources:
            requests:
              memory: "1Gi"
              cpu: "500m"
            limits:
              memory: "2Gi"
              cpu: "1000m"
          livenessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 15
            periodSeconds: 30
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 5
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: orchestrator
  namespace: agents
spec:
  selector:
    app: orchestrator
  ports:
    - name: http
      port: 8080
      targetPort: 8080
    - name: grpc
      port: 50051
      targetPort: 50051
  type: ClusterIP
```

## Ingress 설정

```yaml
# ingress.yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: agents-ingress
  namespace: agents
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/ssl-redirect: "true"
    nginx.ingress.kubernetes.io/proxy-body-size: "10m"
    cert-manager.io/cluster-issuer: "letsencrypt-prod"
spec:
  tls:
    - hosts:
        - api.agents.example.com
      secretName: agents-tls
  rules:
    - host: api.agents.example.com
      http:
        paths:
          - path: /orchestrator
            pathType: Prefix
            backend:
              service:
                name: orchestrator
                port:
                  number: 8080
          - path: /agents/research
            pathType: Prefix
            backend:
              service:
                name: research-agent
                port:
                  number: 8080
```

## Redis 배포 (Helm)

```bash
# Redis 설치
helm repo add bitnami https://charts.bitnami.com/bitnami
helm install redis bitnami/redis \
  --namespace infra \
  --set architecture=replication \
  --set replica.replicaCount=3 \
  --set auth.password=your-password
```

## 모니터링 설정

```yaml
# servicemonitor.yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: agents-monitor
  namespace: monitoring
spec:
  selector:
    matchLabels:
      agent-type: specialist
  namespaceSelector:
    matchNames:
      - agents
  endpoints:
    - port: http
      path: /metrics
      interval: 30s
---
# podmonitor.yaml
apiVersion: monitoring.coreos.com/v1
kind: PodMonitor
metadata:
  name: orchestrator-monitor
  namespace: monitoring
spec:
  selector:
    matchLabels:
      app: orchestrator
  namespaceSelector:
    matchNames:
      - agents
  podMetricsEndpoints:
    - port: http
      path: /metrics
```

## Network Policy

```yaml
# network-policy.yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: agent-network-policy
  namespace: agents
spec:
  podSelector:
    matchLabels:
      agent-type: specialist
  policyTypes:
    - Ingress
    - Egress
  ingress:
    # Orchestrator에서만 접근 허용
    - from:
        - podSelector:
            matchLabels:
              app: orchestrator
      ports:
        - port: 8080
    # Prometheus에서 메트릭 수집 허용
    - from:
        - namespaceSelector:
            matchLabels:
              name: monitoring
      ports:
        - port: 8080
  egress:
    # Redis 접근
    - to:
        - namespaceSelector:
            matchLabels:
              name: infra
          podSelector:
            matchLabels:
              app: redis
      ports:
        - port: 6379
    # 외부 API 호출 (OpenAI 등)
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 10.0.0.0/8
              - 172.16.0.0/12
              - 192.168.0.0/16
      ports:
        - port: 443
    # DNS
    - to:
        - namespaceSelector: {}
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - port: 53
          protocol: UDP
```

## Kustomize 구조

```
k8s/
├── base/
│   ├── kustomization.yaml
│   ├── namespace.yaml
│   ├── config.yaml
│   ├── orchestrator/
│   │   ├── deployment.yaml
│   │   └── service.yaml
│   └── agents/
│       ├── research-agent.yaml
│       ├── writer-agent.yaml
│       └── reviewer-agent.yaml
├── overlays/
│   ├── dev/
│   │   ├── kustomization.yaml
│   │   └── patches/
│   │       └── replicas.yaml
│   └── prod/
│       ├── kustomization.yaml
│       ├── secrets.yaml
│       └── patches/
│           ├── replicas.yaml
│           └── resources.yaml
```

```yaml
# base/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

resources:
  - namespace.yaml
  - config.yaml
  - orchestrator/deployment.yaml
  - orchestrator/service.yaml
  - agents/research-agent.yaml
  - agents/writer-agent.yaml
  - agents/reviewer-agent.yaml

commonLabels:
  app.kubernetes.io/part-of: multi-agent-system
```

```yaml
# overlays/prod/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

resources:
  - ../../base
  - secrets.yaml

patches:
  - path: patches/replicas.yaml
  - path: patches/resources.yaml

images:
  - name: ghcr.io/myorg/research-agent
    newTag: v1.2.0
  - name: ghcr.io/myorg/orchestrator
    newTag: v1.2.0
```

## 배포 명령어

```bash
# 개발 환경 배포
kubectl apply -k k8s/overlays/dev

# 프로덕션 환경 배포
kubectl apply -k k8s/overlays/prod

# 상태 확인
kubectl get pods -n agents
kubectl get svc -n agents

# 로그 확인
kubectl logs -f deployment/orchestrator -n agents
kubectl logs -f deployment/research-agent -n agents
```
