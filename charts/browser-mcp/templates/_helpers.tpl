{{- define "browser-mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- define "browser-mcp.fullname" -}}
{{- default (printf "%s-%s" .Release.Name (include "browser-mcp.name" .)) .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- define "browser-mcp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
app.kubernetes.io/name: {{ include "browser-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
{{- define "browser-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "browser-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end -}}
{{- define "browser-mcp.image" -}}
{{- if .Values.image.digest -}}
{{ printf "%s@%s" .Values.image.repository .Values.image.digest }}
{{- else -}}
{{ printf "%s:%s" .Values.image.repository (default (printf "%s-community" .Chart.AppVersion) .Values.image.tag) }}
{{- end -}}
{{- end -}}
{{- define "browser-mcp.migrationName" -}}
{{ include "browser-mcp.fullname" . }}-migrate-{{ .Release.Revision }}
{{- end -}}
{{- define "browser-mcp.podSecurity" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile: { type: RuntimeDefault }
{{- end -}}
{{- define "browser-mcp.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: ["ALL"] }
{{- end -}}
{{- define "browser-mcp.databaseEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ required "secrets.existingSecret is required" .Values.secrets.existingSecret }}
      key: {{ .Values.secrets.keys.databaseUrl }}
{{- end -}}
{{- define "browser-mcp.env" -}}
{{ include "browser-mcp.databaseEnv" . }}
- name: PUBLIC_URL
  value: {{ required "config.publicUrl is required" .Values.config.publicUrl | quote }}
- name: AUTH_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.existingSecret }}
      key: {{ .Values.secrets.keys.authSecret }}
- name: SETTINGS_ENCRYPTION_KEY
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.existingSecret }}
      key: {{ .Values.secrets.keys.settingsEncryptionKey }}
{{- end -}}
