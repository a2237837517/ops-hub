package main

// 能力标记：Hub 通过 hello 里上报的 features 判断新能力是否可用。
// 旧版 agent 不上报时 Hub 自动走原有兼容路径。
var agentFeatureList = []string{
	"sys.wait",
	"sys.processes",
	"sys.ports",
	"sys.services",
	"sys.service.action",
	"shell.caps",
	"shell.auto",
	"shell.pwsh",
	"shell.session",
	"binaryChunks",
	"detachedJobs",
	"scriptFile",
	"job.timeline",
}

func agentFeatures() []string {
	out := make([]string, len(agentFeatureList))
	copy(out, agentFeatureList)
	return out
}

func hasAgentFeature(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}
