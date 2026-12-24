package main

import (
	"encoding/binary"
	"encoding/json"
)

// WS 二进制数据帧（Agent <-> Hub），用于大块输出和文件传输，避免 JSON+base64 的 33% 开销。
// 帧格式：[magic=0x4f][kind=1字节][headerLen=4字节大端][header JSON][原始数据]
// 现有隧道流帧首字节是 1~5，用 0x4f 区分。
const (
	binaryFrameMagic       = 0x4f
	binaryKindExecChunk    = 1
	binaryKindFileUpload   = 2
	binaryKindFileDownload = 3
)

func encodeBinaryFrame(kind byte, header any, payload []byte) ([]byte, error) {
	headerBytes, err := json.Marshal(header)
	if err != nil {
		return nil, err
	}
	frame := make([]byte, 6+len(headerBytes)+len(payload))
	frame[0] = binaryFrameMagic
	frame[1] = kind
	binary.BigEndian.PutUint32(frame[2:6], uint32(len(headerBytes)))
	copy(frame[6:], headerBytes)
	copy(frame[6+len(headerBytes):], payload)
	return frame, nil
}

func (a *Agent) setServerFeatures(features []string) {
	a.binaryChunks.Store(hasAgentFeature(features, "binaryChunks"))
}

func (a *Agent) sendBinaryFrame(kind byte, header any, payload []byte) error {
	frame, err := encodeBinaryFrame(kind, header, payload)
	if err != nil {
		return err
	}
	return a.sendBinary(frame)
}

func (a *Agent) handleBinaryMessage(raw []byte) {
	if len(raw) < 6 || raw[0] != binaryFrameMagic {
		a.handleStreamFrame(raw)
		return
	}
	kind := raw[1]
	headerLen := int(binary.BigEndian.Uint32(raw[2:6]))
	if headerLen < 0 || 6+headerLen > len(raw) {
		a.log.Warnf("收到非法二进制帧: headerLen=%d len=%d", headerLen, len(raw))
		return
	}
	header := raw[6 : 6+headerLen]
	payload := raw[6+headerLen:]
	switch kind {
	case binaryKindFileUpload:
		var h struct {
			TransferID string `json:"transferId"`
			Offset     int64  `json:"offset"`
		}
		if err := json.Unmarshal(header, &h); err != nil {
			a.log.Warnf("解析文件上传帧失败: %v", err)
			return
		}
		a.uploadChunk(Incoming{
			Type:       "file.upload.chunk",
			TransferID: h.TransferID,
			Offset:     h.Offset,
			RawData:    payload,
		})
	default:
		a.log.Debugf("忽略未知二进制帧 kind=%d", kind)
	}
}
