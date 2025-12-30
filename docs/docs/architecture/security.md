---
sidebar_position: 3
---

# 보안 설정

Multi-Agent System의 보안 구현 가이드입니다.

## 인증 (Authentication)

### JWT 기반 서비스 인증

```python
from fastapi import FastAPI, Depends, HTTPException, Security
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from jose import jwt, JWTError
from datetime import datetime, timedelta

app = FastAPI()
security = HTTPBearer()

SECRET_KEY = "your-secret-key"
ALGORITHM = "HS256"

class ServiceAuth:
    def __init__(self, secret_key: str):
        self.secret_key = secret_key

    def create_service_token(
        self,
        service_id: str,
        scopes: list[str],
        expires_delta: timedelta = timedelta(hours=1)
    ) -> str:
        """서비스 간 통신용 토큰 생성"""
        payload = {
            "sub": service_id,
            "scopes": scopes,
            "type": "service",
            "exp": datetime.utcnow() + expires_delta,
            "iat": datetime.utcnow()
        }
        return jwt.encode(payload, self.secret_key, algorithm=ALGORITHM)

    def verify_token(self, token: str) -> dict:
        try:
            payload = jwt.decode(
                token, self.secret_key, algorithms=[ALGORITHM]
            )
            return payload
        except JWTError:
            raise HTTPException(status_code=401, detail="Invalid token")

async def get_current_service(
    credentials: HTTPAuthorizationCredentials = Security(security)
) -> dict:
    auth = ServiceAuth(SECRET_KEY)
    return auth.verify_token(credentials.credentials)

@app.post("/execute")
async def execute_task(
    task: dict,
    service: dict = Depends(get_current_service)
):
    # 권한 확인
    if "execute" not in service.get("scopes", []):
        raise HTTPException(status_code=403, detail="Insufficient permissions")

    return await agent.execute(task)
```

### mTLS (Mutual TLS)

```python
import ssl
from fastapi import FastAPI
import uvicorn

def create_ssl_context():
    """클라이언트 인증서 검증이 포함된 SSL 컨텍스트"""
    ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)

    # 서버 인증서
    ssl_context.load_cert_chain(
        certfile="/certs/server.crt",
        keyfile="/certs/server.key"
    )

    # 클라이언트 인증서 검증
    ssl_context.verify_mode = ssl.CERT_REQUIRED
    ssl_context.load_verify_locations("/certs/ca.crt")

    return ssl_context

if __name__ == "__main__":
    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=443,
        ssl_context=create_ssl_context()
    )
```

### Kubernetes Service Account

```yaml
# service-account.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: research-agent
  namespace: agents
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: agent-role
  namespace: agents
rules:
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get"]
    resourceNames: ["agent-config"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: agent-role-binding
  namespace: agents
subjects:
  - kind: ServiceAccount
    name: research-agent
roleRef:
  kind: Role
  name: agent-role
  apiGroup: rbac.authorization.k8s.io
```

## 권한 관리 (Authorization)

### RBAC (Role-Based Access Control)

```python
from enum import Enum
from functools import wraps

class Permission(str, Enum):
    EXECUTE_TASK = "execute:task"
    READ_RESULT = "read:result"
    MANAGE_AGENT = "manage:agent"
    ADMIN = "admin:all"

class Role(str, Enum):
    AGENT = "agent"
    ORCHESTRATOR = "orchestrator"
    ADMIN = "admin"

ROLE_PERMISSIONS = {
    Role.AGENT: [Permission.EXECUTE_TASK, Permission.READ_RESULT],
    Role.ORCHESTRATOR: [
        Permission.EXECUTE_TASK,
        Permission.READ_RESULT,
        Permission.MANAGE_AGENT
    ],
    Role.ADMIN: [Permission.ADMIN]
}

def require_permission(permission: Permission):
    def decorator(func):
        @wraps(func)
        async def wrapper(*args, service: dict, **kwargs):
            role = Role(service.get("role", "agent"))
            permissions = ROLE_PERMISSIONS.get(role, [])

            if Permission.ADMIN not in permissions and permission not in permissions:
                raise HTTPException(
                    status_code=403,
                    detail=f"Permission {permission} required"
                )

            return await func(*args, service=service, **kwargs)
        return wrapper
    return decorator

@app.delete("/agents/{agent_id}")
@require_permission(Permission.MANAGE_AGENT)
async def delete_agent(
    agent_id: str,
    service: dict = Depends(get_current_service)
):
    return await agent_registry.remove(agent_id)
```

### Policy-Based Access Control (OPA)

```python
import httpx

class OPAClient:
    def __init__(self, opa_url: str):
        self.opa_url = opa_url
        self.client = httpx.AsyncClient()

    async def check_policy(
        self,
        action: str,
        resource: str,
        subject: dict
    ) -> bool:
        response = await self.client.post(
            f"{self.opa_url}/v1/data/authz/allow",
            json={
                "input": {
                    "action": action,
                    "resource": resource,
                    "subject": subject
                }
            }
        )
        return response.json().get("result", False)

# OPA 정책 (Rego)
"""
# policy.rego
package authz

default allow = false

# Orchestrator는 모든 Agent 실행 가능
allow {
    input.subject.role == "orchestrator"
    input.action == "execute"
    startswith(input.resource, "agent:")
}

# Agent는 자신의 리소스만 접근 가능
allow {
    input.subject.role == "agent"
    input.resource == concat(":", ["agent", input.subject.id])
}
"""

@app.post("/agents/{agent_id}/execute")
async def execute_on_agent(
    agent_id: str,
    task: dict,
    service: dict = Depends(get_current_service)
):
    allowed = await opa.check_policy(
        action="execute",
        resource=f"agent:{agent_id}",
        subject=service
    )
    if not allowed:
        raise HTTPException(status_code=403, detail="Access denied")

    return await agent_registry.get(agent_id).execute(task)
```

## 시크릿 관리

### HashiCorp Vault 연동

```python
import hvac
from functools import lru_cache

class VaultClient:
    def __init__(self, vault_addr: str, role_id: str, secret_id: str):
        self.client = hvac.Client(url=vault_addr)
        self.authenticate(role_id, secret_id)

    def authenticate(self, role_id: str, secret_id: str):
        self.client.auth.approle.login(
            role_id=role_id,
            secret_id=secret_id
        )

    @lru_cache(maxsize=100)
    def get_secret(self, path: str) -> dict:
        secret = self.client.secrets.kv.v2.read_secret_version(path=path)
        return secret["data"]["data"]

    def get_api_key(self, provider: str) -> str:
        secrets = self.get_secret(f"agents/api-keys")
        return secrets.get(provider)

# 사용 예시
vault = VaultClient(
    vault_addr="http://vault:8200",
    role_id=os.environ["VAULT_ROLE_ID"],
    secret_id=os.environ["VAULT_SECRET_ID"]
)

openai_key = vault.get_api_key("openai")
```

### Kubernetes Secrets

```yaml
# secrets.yaml
apiVersion: v1
kind: Secret
metadata:
  name: agent-secrets
  namespace: agents
type: Opaque
stringData:
  OPENAI_API_KEY: "sk-..."
  REDIS_PASSWORD: "password"
---
# External Secrets Operator로 Vault 연동
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: agent-vault-secrets
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: agent-secrets
  data:
    - secretKey: OPENAI_API_KEY
      remoteRef:
        key: agents/api-keys
        property: openai
```

## 네트워크 보안

### Network Policy (Kubernetes)

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: agent-network-policy
  namespace: agents
spec:
  podSelector:
    matchLabels:
      app: agent
  policyTypes:
    - Ingress
    - Egress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: orchestrator
      ports:
        - port: 8080
  egress:
    - to:
        - podSelector:
            matchLabels:
              app: redis
      ports:
        - port: 6379
    - to:
        - namespaceSelector: {}
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - port: 53
          protocol: UDP
```

### Rate Limiting

```python
from fastapi import FastAPI, Request
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

limiter = Limiter(key_func=get_remote_address)
app = FastAPI()
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

@app.post("/execute")
@limiter.limit("100/minute")
async def execute_task(request: Request, task: dict):
    return await agent.execute(task)

# 서비스별 Rate Limit
def get_service_key(request: Request) -> str:
    auth = request.headers.get("Authorization", "")
    token = auth.replace("Bearer ", "")
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        return payload.get("sub", "anonymous")
    except:
        return "anonymous"

@app.post("/heavy-task")
@limiter.limit("10/minute", key_func=get_service_key)
async def heavy_task(request: Request, task: dict):
    return await agent.execute_heavy(task)
```

## 감사 로깅

```python
import structlog
from datetime import datetime

logger = structlog.get_logger()

class AuditLogger:
    async def log_action(
        self,
        action: str,
        actor: str,
        resource: str,
        result: str,
        details: dict = None
    ):
        await logger.info(
            "audit_log",
            action=action,
            actor=actor,
            resource=resource,
            result=result,
            details=details,
            timestamp=datetime.utcnow().isoformat()
        )

audit = AuditLogger()

@app.post("/execute")
async def execute_task(
    task: dict,
    service: dict = Depends(get_current_service)
):
    try:
        result = await agent.execute(task)
        await audit.log_action(
            action="execute_task",
            actor=service["sub"],
            resource=f"task:{task['task_id']}",
            result="success"
        )
        return result
    except Exception as e:
        await audit.log_action(
            action="execute_task",
            actor=service["sub"],
            resource=f"task:{task['task_id']}",
            result="failure",
            details={"error": str(e)}
        )
        raise
```
