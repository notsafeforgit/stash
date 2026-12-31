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

func TestV3ManifestReusesCachedProbeAndRecordsStartHint(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "clip.mp4")
	require.NoError(t, os.WriteFile(path, []byte("clip-v1"), 0o600))

	probeCountFile := filepath.Join(dir, "ffprobe.count")
	probeScript := filepath.Join(dir, "ffprobe")
	require.NoError(t, os.WriteFile(probeScript, []byte("#!/bin/sh\n"+
		"if [ \"$1\" = -version ]; then echo \"ffprobe version 7.1\"; exit 0; fi\n"+
		"echo 1 >> \""+probeCountFile+"\"\n"+
		"cat <<'EOF'\n"+
		`{"streams":[{"codec_type":"video","codec_name":"h264","width":640,"height":360,"r_frame_rate":"30/1"}],"format":{"duration":"120.0","size":"7"}}`+
		"\nEOF\n"), 0o700))

	sm := NewStreamManager(dir, NewEncoder("ffmpeg"), NewFFProbe(probeScript), encodingTestConfig{}, nil)
	t.Cleanup(sm.Shutdown)
	vf := &models.VideoFile{BaseFile: &models.BaseFile{ID: 99, Path: path}, Width: 640, Height: 360, Duration: 120, FrameRate: 30}

	// Serve two media manifests (main + scrub) and probeSourceInfo: all share one ffprobe run.
	for _, rawURL := range []string{
		"/scene/1/stream.m3u8/video.m3u8?stream_session=main",
		"/scene/1/stream.scrub.m3u8/video.m3u8?stream_session=scrub1&start=42.5",
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", rawURL, nil)
		sm.ServeV3Manifest(w, r, V3StreamTypeHLSScrub, vf, "LOW")
		require.Equal(t, 200, w.Code)
	}
	_ = sm.probeSourceInfoCached(vf)

	probeLines, err := os.ReadFile(probeCountFile)
	require.NoError(t, err)
	require.Equal(t, "1\n", string(probeLines), "manifests and source-info probe must share one cached ffprobe call")

	hint, ok := sm.v3StartHints.Get(v3StreamSessionKey{fileID: 99, session: "scrub1"})
	require.True(t, ok)
	require.Equal(t, 21, hint)
}

func TestV3ScrubCachedSegmentServesImmediately(t *testing.T) {
	cacheDir := t.TempDir()
	// Construct StreamManager without background monitor goroutine so a cached
	// segment can only succeed if ServeV3Segment serves it directly.
	sm := &StreamManager{
		cacheDir:         cacheDir,
		config:           encodingTestConfig{},
		v3RunningStreams: make(map[string]*v3RunningStream),
	}
	vf := &models.VideoFile{BaseFile: &models.BaseFile{ID: 7, Path: "clip.mp4"}, Duration: 60, FrameRate: 30}
	dir := V3StreamTypeHLSScrub.SessionDir("hash1", 240, "sess1")
	outputDir := filepath.Join(cacheDir, dir)
	require.NoError(t, os.MkdirAll(outputDir, 0o755))
	payload := []byte("cached-fmp4-segment-bytes")
	require.NoError(t, os.WriteFile(filepath.Join(outputDir, "video_5.m4s"), payload, 0o600))
	sm.v3RunningStreams[dir] = &v3RunningStream{
		dir:              dir,
		session:          "sess1",
		streamType:       V3StreamTypeHLSScrub,
		vf:               vf,
		maxTranscodeSize: 240,
		outputDir:        outputDir,
		lastAccessed:     time.Now(),
	}

	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/scene/7/stream.scrub.m3u8/video/5.m4s?stream_session=sess1", nil)
	sm.ServeV3Segment(w, r, V3StreamOptions{
		StreamType: V3StreamTypeHLSScrub,
		VideoFile:  vf,
		Resolution: "LOW",
		Hash:       "hash1",
		Track:      TrackVideo,
		Segment:    "5",
	})
	require.Equal(t, 200, w.Code)
	require.Equal(t, payload, w.Body.Bytes())
	require.Contains(t, w.Header().Get("Cache-Control"), "immutable")
}

func TestV3ScrubMaxSegmentGapRestartsSooner(t *testing.T) {
	sm := &StreamManager{}
	newStream := func(streamType *V3StreamType) (*v3RunningStream, *bool) {
		cancelled := false
		tp := &v3TranscodeProcess{
			start:    0,
			tracks:   []Track{TrackVideo},
			progress: map[Track]int{TrackVideo: 10},
			cancel:   func() { cancelled = true },
		}
		return &v3RunningStream{streamType: streamType, tp: tp}, &cancelled
	}

	// Scrub jumps 3 segments ahead (> v3ScrubMaxSegmentGap=2): restarts immediately.
	scrubStream, scrubCancelled := newStream(V3StreamTypeHLSScrub)
	require.True(t, sm.ensureV3Transcode(scrubStream, &v3WaitingSegment{idx: 13}))
	require.True(t, *scrubCancelled)

	// Scrub jumps 2 segments ahead (<= v3ScrubMaxSegmentGap): keeps encoding.
	scrubNear, scrubNearCancelled := newStream(V3StreamTypeHLSScrub)
	require.False(t, sm.ensureV3Transcode(scrubNear, &v3WaitingSegment{idx: 12}))
	require.False(t, *scrubNearCancelled)

	// Normal playback allows up to maxSegmentGap (5) before restarting.
	hlsStream, hlsCancelled := newStream(V3StreamTypeHLS)
	require.False(t, sm.ensureV3Transcode(hlsStream, &v3WaitingSegment{idx: 15}))
	require.False(t, *hlsCancelled)
}

func TestV3ScrubHDRToneMappingMatchesStillAndIsFrameConsistent(t *testing.T) {
	encoderPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg required")
	}
	probePath, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	// Verify VAAPI fullhw scrub filter scales in 10-bit before software tone mapping
	// and never uses tonemap_opencl's temporal peak/average detector.
	enc := NewEncoder(encoderPath)
	hlg := colorTransferHLG
	vaapiVf := &models.VideoFile{Width: 3840, Height: 2160, ColorTransfer: &hlg}
	vaapiFilter, ok := enc.hlsScrubHDRFilter(VideoCodecV264, vaapiVf, 240, colorMetadataFromModel(vaapiVf), true)
	require.True(t, ok)
	require.Contains(t, string(vaapiFilter), "scale_vaapi=w=426:h=240:format=p010,hwdownload,format=p010")
	if enc.SupportsFilter("tonemapx") {
		require.Contains(t, string(vaapiFilter), "tonemapx=tonemap=mobius:p=bt709:t=bt709:m=bt709:r=tv:format=yuv420p")
	} else {
		require.Contains(t, string(vaapiFilter), "zscale=t=linear:npl=500")
		require.Contains(t, string(vaapiFilter), "tonemap=mobius:param=0.3:desat=2")
	}
	require.NotContains(t, string(vaapiFilter), "tonemap_opencl")

	// When tonemapx is advertised (Jellyfin FFmpeg), prefer it for exact parity with tonemap_opencl.
	tonemapxEnc := &FFMpeg{filters: map[string]bool{"tonemapx": true}}
	txFilter, txOK := tonemapxEnc.hlsScrubHDRFilter(VideoCodecV264, vaapiVf, 240, colorMetadataFromModel(vaapiVf), true)
	require.True(t, txOK)
	require.Contains(t, string(txFilter), "scale_vaapi=w=426:h=240:format=p010,hwdownload,format=p010,setparams=color_trc=arib-std-b67")
	require.Contains(t, string(txFilter), "tonemapx=tonemap=mobius:p=bt709:t=bt709:m=bt709:r=tv:format=yuv420p")

	for _, transfer := range []string{colorTransferHLG, colorTransferPQ} {
		t.Run(transfer, func(t *testing.T) {
			dir := t.TempDir()
			source := filepath.Join(dir, "hdr.mkv")
			out, err := exec.CommandContext(ctx, encoderPath, "-v", "error", "-f", "lavfi",
				"-i", "nullsrc=s=640x360:r=30,format=yuv420p10le,geq=lum=512:cb=512:cr=512,setparams=color_primaries=bt2020:color_trc="+transfer+":colorspace=bt2020nc:range=tv",
				"-t", "2.1", "-c:v", "libx265", "-preset", "ultrafast", "-g", "60",
				"-x265-params", "log-level=error:pools=1:frame-threads=1:colorprim=bt2020:transfer="+transfer+":colormatrix=bt2020nc",
				"-color_primaries", "bt2020", "-color_trc", transfer, "-colorspace", "bt2020nc", "-color_range", "tv",
				source).CombinedOutput()
			require.NoError(t, err, "%s", out)

			trc := transfer
			vf := &models.VideoFile{BaseFile: &models.BaseFile{Path: source}, Width: 640, Height: 360, FrameRate: 30, VideoCodec: Hevc, Duration: 2.1, ColorTransfer: &trc}
			sm := &StreamManager{encoder: enc, ffprobe: NewFFProbe(probePath), config: encodingTestConfig{}, context: ctx}
			outputDir := t.TempDir()
			stream := &v3RunningStream{streamType: V3StreamTypeHLSScrub, vf: vf, outputDir: outputDir, maxTranscodeSize: 240}
			args := stream.makeStreamArgs(sm, 0)
			// Software scrub path scales to 240p before tone mapping.
			argsJoined := ""
			for _, a := range args {
				argsJoined += " " + a
			}
			if enc.SupportsFilter("tonemapx") {
				require.Contains(t, argsJoined, "scale=-2:240,tonemapx=")
			} else {
				require.Contains(t, argsJoined, "scale=-2:240,zscale=t=linear")
			}

			out, err = exec.CommandContext(ctx, encoderPath, args...).CombinedOutput()
			require.NoError(t, err, "%s", out)

			initBytes, err := os.ReadFile(filepath.Join(outputDir, ".init_video.mp4"))
			require.NoError(t, err)
			segBytes, err := os.ReadFile(filepath.Join(outputDir, ".video_0.m4s"))
			require.NoError(t, err)
			joined := filepath.Join(dir, "scrub.mp4")
			require.NoError(t, os.WriteFile(joined, append(initBytes, segBytes...), 0o600))

			// Decode first 10 frames of scrub segment and verify frame 0 matches later frames.
			rawVideo, err := exec.CommandContext(ctx, encoderPath, "-v", "error", "-i", joined, "-frames:v", "10", "-pix_fmt", "rgb24", "-f", "rawvideo", "-").Output()
			require.NoError(t, err)
			frameBytes := 426 * 240 * 3
			require.GreaterOrEqual(t, len(rawVideo), frameBytes*10)
			frame0Luma := int(rawVideo[0])
			frame9Luma := int(rawVideo[frameBytes*9])
			require.InDelta(t, frame0Luma, frame9Luma, 2, "frame 0 and later frames must have identical tone-mapped brightness")
			if transfer == colorTransferHLG {
				// Mid-gray HLG (512/1024) must stay near natural SDR midtone (~100) rather than blowing out (~180+ with npl=100).
				require.Less(t, frame0Luma, 130, "HLG midtone must not be blown out")
				require.Greater(t, frame0Luma, 70, "HLG midtone must not be crushed")
			}

			// Compare against Tier 1 keyframe still.
			stillFilter := keyframeStillFilter(enc, vf, colorMetadataFromModel(vf), 240)
			still, err := enc.extractKeyframeStill(ctx, source, 0, true, stillFilter, 5*time.Second)
			require.NoError(t, err)
			stillPath := filepath.Join(dir, "still.jpg")
			require.NoError(t, os.WriteFile(stillPath, still.jpeg, 0o600))
			rawStill, err := exec.CommandContext(ctx, encoderPath, "-v", "error", "-i", stillPath, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-").Output()
			require.NoError(t, err)
			require.InDelta(t, int(rawStill[0]), frame0Luma, 4, "scrub stream must match keyframe still tone mapping")
		})
	}
}
