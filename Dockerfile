# 多阶段极简构建（纯 Go SQLite，零 CGO，单二进制内嵌 Web UI，非 root 最小权限运行）
FROM golang:1.27-alpine AS builder

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download

COPY . .
ARG VERSION=0.1.1
ARG COMMIT=docker
ARG BUILD_TIME=unknown
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath \
    -ldflags="-s -w -X github.com/allen0039/agy-scout/internal/version.Version=${VERSION} -X github.com/allen0039/agy-scout/internal/version.Commit=${COMMIT} -X github.com/allen0039/agy-scout/internal/version.BuildTime=${BUILD_TIME}" \
    -o /out/agy-scout ./cmd/agy-scout

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata \
    && adduser -D -u 10001 agy \
    && mkdir -p /data \
    && chown -R agy:agy /data

ENV TZ=Asia/Shanghai
ENV AGY_SCOUT_ADDR=0.0.0.0:8096
ENV AGY_SCOUT_DB=/data/agy-scout.db
ENV AGY_SCOUT_TRUST_PROXY=127.0.0.1,::1

COPY --from=builder --chown=agy:agy /out/agy-scout /usr/local/bin/agy-scout

USER agy
VOLUME ["/data"]
EXPOSE 8096

ENTRYPOINT ["/usr/local/bin/agy-scout"]
CMD ["serve"]
