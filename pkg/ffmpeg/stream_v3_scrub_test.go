package ffmpeg

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/stashapp/stash/pkg/models"
	"github.com/stretchr/testify/require"
)

func parsePTS(t *testing.T, value string) float64 {
	t.Helper()
	pts, err := strconv.ParseFloat(value, 64)
	require.NoError(t, err)
	return pts
}

func TestV3ScrubManifestIsLowResolutionAndSilent(t *testing.T) {
	vf := &models.VideoFile{Width: 2160, Height: 3840, FrameRate: 59.94, AudioCodec: "opus"}
	sm := &StreamManager{config: encodingTestConfig{maxResolution: models.StreamingResolutionEnumOriginal}}
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/scene/test/stream.scrub.master.m3u8?stream_session=preview&resolution=LOW", nil)
	sm.ServeV3MasterManifest(w, r, V3StreamTypeHLSScrub, vf, "ORIGINAL")
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Body.String(), "RESOLUTION=240x426")
	require.Contains(t, w.Body.String(), "stream.scrub.m3u8/video.m3u8?")
	require.NotContains(t, w.Body.String(), "AUDIO")
	require.NotContains(t, w.Body.String(), "mp4a")
	require.Equal(t, "opus", vf.AudioCodec)
}

func TestV3ScrubEncodeKeepsFrameCadenceWithoutAudio(t *testing.T) {
	encoder, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg required")
	}
	probe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dir := t.TempDir()
	source := filepath.Join(dir, "source.mp4")
	output, err := exec.CommandContext(ctx, encoder, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=59.94:duration=4.01", "-f", "lavfi", "-i", "sine=duration=4.01", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source).CombinedOutput()
	require.NoError(t, err, "%s", output)
	stream := &v3RunningStream{streamType: V3StreamTypeHLSScrub,
		vf:        &models.VideoFile{BaseFile: &models.BaseFile{Path: source}, Width: 640, Height: 360, FrameRate: 59.94, AudioCodec: "aac"},
		outputDir: dir, maxTranscodeSize: 240,
	}
	stream.sourceInfoOnce.Do(func() {})
	sm := &StreamManager{context: ctx, encoder: NewEncoder(encoder), config: encodingTestConfig{}}
	output, err = exec.CommandContext(ctx, encoder, stream.makeStreamArgs(sm, 1)...).CombinedOutput()
	require.NoError(t, err, "%s", output)
	init, err := os.ReadFile(filepath.Join(dir, ".init_video.mp4"))
	require.NoError(t, err)
	segment, err := os.ReadFile(filepath.Join(dir, ".video_1.m4s"))
	require.NoError(t, err)
	joined := filepath.Join(dir, "preview.mp4")
	require.NoError(t, os.WriteFile(joined, append(init, segment...), 0600))
	output, err = exec.CommandContext(ctx, probe, "-v", "error", "-count_frames", "-show_entries", "stream=codec_type,width,height,nb_read_frames:frame=pts_time,key_frame", "-of", "json", joined).Output()
	require.NoError(t, err)
	var decoded struct {
		Streams []struct {
			Width, Height int
			Frames        string `json:"nb_read_frames"`
			CodecType     string `json:"codec_type"`
		}
		Frames []struct {
			PTS      string `json:"pts_time"`
			KeyFrame int    `json:"key_frame"`
		}
	}
	require.NoError(t, json.Unmarshal(output, &decoded))
	require.Len(t, decoded.Streams, 1)
	require.Equal(t, "video", decoded.Streams[0].CodecType)
	require.Equal(t, 426, decoded.Streams[0].Width)
	require.Equal(t, 240, decoded.Streams[0].Height)
	require.Equal(t, "120", decoded.Streams[0].Frames)
	require.Len(t, decoded.Frames, 120)
	require.InDelta(t, hlsSegmentDuration(59.94), parsePTS(t, decoded.Frames[0].PTS), 0.0001)
	var keyframeIndices []int
	for i, frame := range decoded.Frames {
		if frame.KeyFrame == 1 {
			keyframeIndices = append(keyframeIndices, i)
		}
		if i > 0 {
			require.InDelta(t, 1/59.94, parsePTS(t, frame.PTS)-parsePTS(t, decoded.Frames[i-1].PTS), 0.0001)
		}
	}
	require.Equal(t, []int{0, 30, 60, 90}, keyframeIndices)
	_, err = os.Stat(filepath.Join(dir, ".init_audio.mp4"))
	require.True(t, os.IsNotExist(err))
}

func TestV3ScrubGopDividesSegmentGop(t *testing.T) {
	for _, fps := range []float64{23.976, 24, 25, 29.97, 30, 50, 59.94, 60} {
		segGop := hlsGopSize(fps)
		subGop := hlsScrubGopSize(fps)
		require.Greater(t, subGop, 0)
		require.Less(t, subGop, segGop, "fps=%v", fps)
		require.Zero(t, segGop%subGop, "fps=%v segGop=%d subGop=%d", fps, segGop, subGop)
	}
}

func TestV3ProbeAndFullHWCachesReuseResultsAcrossStreams(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "clip.mp4")
	require.NoError(t, os.WriteFile(path, []byte("clip-v1"), 0o600))

	probeCountFile := filepath.Join(dir, "ffprobe.count")
	probeScript := filepath.Join(dir, "ffprobe")
	require.NoError(t, os.WriteFile(probeScript, []byte("#!/bin/sh\n"+
		"if [ \"$1\" = -version ]; then echo \"ffprobe version 7.1\"; exit 0; fi\n"+
		"echo 1 >> \""+probeCountFile+"\"\n"+
		"cat <<'EOF'\n"+
		`{"streams":[{"codec_type":"video","codec_name":"h264","width":640,"height":360,"color_primaries":"bt2020","color_transfer":"smpte2084","color_space":"bt2020nc","color_range":"tv","side_data_list":[{"side_data_type":"Display Matrix","rotation":90}]}],"format":{"duration":"10.0","size":"7"}}`+
		"\nEOF\n"), 0o700))

	ffmpegCountFile := filepath.Join(dir, "ffmpeg.count")
	ffmpegScript := filepath.Join(dir, "ffmpeg")
	require.NoError(t, os.WriteFile(ffmpegScript, []byte("#!/bin/sh\n"+
		"if [ \"$1\" = -version ]; then echo \"ffmpeg version 7.1\"; exit 0; fi\n"+
		"if [ \"$2\" = -encoders ]; then echo \" V..... libx264 H.264\"; exit 0; fi\n"+
		"echo 1 >> \""+ffmpegCountFile+"\"\n"+
		"exit 0\n"), 0o700))

	sm := NewStreamManager(dir, NewEncoder(ffmpegScript), NewFFProbe(probeScript), encodingTestConfig{}, nil)
	t.Cleanup(sm.Shutdown)
	vf := &models.VideoFile{BaseFile: &models.BaseFile{Path: path}, Width: 640, Height: 360}

	// Two separate streams (e.g. main HLS + hls-scrub) share one ffprobe call.
	first := sm.probeSourceInfoCached(vf)
	second := sm.probeSourceInfoCached(vf)
	require.Equal(t, int64(90), first.displayRotation)
	require.Equal(t, colorTransferPQ, first.sourceColor.Transfer)
	require.Equal(t, first, second)
	probeLines, err := os.ReadFile(probeCountFile)
	require.NoError(t, err)
	require.Equal(t, "1\n", string(probeLines))

	// Repeated full-HW capability checks with the same signature reuse the cached result.
	require.True(t, sm.canFullHWTranscodeCached(VideoCodecV264, vf, 90, "scale_vaapi=-2:240", CodecInit(VideoCodecV264)))
	require.True(t, sm.canFullHWTranscodeCached(VideoCodecV264, vf, 90, "scale_vaapi=-2:240", CodecInit(VideoCodecV264)))
	ffmpegLines, err := os.ReadFile(ffmpegCountFile)
	require.NoError(t, err)
	require.Equal(t, "1\n", string(ffmpegLines))

	// Modifying the file invalidates both caches.
	require.NoError(t, os.WriteFile(path, []byte("clip-v2-longer"), 0o600))
	_ = sm.probeSourceInfoCached(vf)
	require.True(t, sm.canFullHWTranscodeCached(VideoCodecV264, vf, 90, "scale_vaapi=-2:240", CodecInit(VideoCodecV264)))
	probeLines, err = os.ReadFile(probeCountFile)
	require.NoError(t, err)
	require.Equal(t, "1\n1\n", string(probeLines))
	ffmpegLines, err = os.ReadFile(ffmpegCountFile)
	require.NoError(t, err)
	require.Equal(t, "1\n1\n", string(ffmpegLines))
}
