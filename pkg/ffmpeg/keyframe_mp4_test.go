package ffmpeg

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stashapp/stash/pkg/fsutil"
	"github.com/stretchr/testify/require"
)

func TestParseMP4KeyframesMatchesFFProbe(t *testing.T) {
	encoder, probe := keyframeTestTools(t)
	ffprobe := NewFFProbe(probe)
	dir := t.TempDir()

	// 1. Standard MP4 with B-frames (ctts + elst + AAC audio), trailing moov.
	standard := filepath.Join(dir, "standard.mp4")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
		"-t", "5",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-bf", "2",
		"-c:a", "aac",
		standard,
	)

	// 2. Faststart MP4 (moov before mdat) at fractional NTSC 59.94 fps.
	faststart := filepath.Join(dir, "faststart_5994.mp4")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=59.94",
		"-t", "4.5",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0", "-bf", "2",
		"-movflags", "+faststart",
		faststart,
	)

	// 3. All-intra MP4 (no stss box).
	allIntra := filepath.Join(dir, "all_intra.mp4")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10",
		"-t", "1",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "1", "-bf", "0",
		allIntra,
	)

	cases := []struct {
		name string
		path string
	}{
		{name: "standard-bframes-aac", path: standard},
		{name: "faststart-59.94fps", path: faststart},
		{name: "all-intra", path: allIntra},
	}

	// 4. HDR10 HEVC MP4 with container colr (nclx) tags, if libx265 is available.
	encoders := runKeyframeTool(t, encoder, "-hide_banner", "-encoders")
	if bytes.Contains(encoders, []byte("libx265")) {
		hdr := filepath.Join(dir, "hdr10.mp4")
		runKeyframeTool(t, encoder,
			"-v", "error",
			"-f", "lavfi", "-i", "nullsrc=s=64x64:r=30,format=yuv420p10le,geq=lum=512:cb=512:cr=512,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
			"-t", "2.1",
			"-c:v", "libx265", "-preset", "ultrafast", "-g", "30",
			"-x265-params", "log-level=error:pools=1:frame-threads=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
			"-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv",
			hdr,
		)
		cases = append(cases, struct {
			name string
			path string
		}{name: "hdr10-hevc-colr", path: hdr})
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			started := time.Now()
			got, err := parseMP4Keyframes(tc.path)
			elapsed := time.Since(started)
			require.NoError(t, err)

			want, err := ffprobe.scanKeyframes(context.Background(), tc.path, 30*time.Second)
			require.NoError(t, err)

			require.Equal(t, want.times, got.times)
			require.Equal(t, want.startUS, got.startUS)
			if want.color.isHDR() {
				require.Equal(t, want.color.Transfer, got.color.Transfer)
				require.Equal(t, want.color.Primaries, got.color.Primaries)
				require.Equal(t, want.color.Space, got.color.Space)
				require.True(t, got.color.isHDR())
			}
			t.Logf("%s: %d keyframes parsed in %s", tc.name, len(got.times), elapsed)
		})
	}
}

func TestParseMP4KeyframesSkipsFFProbeInService(t *testing.T) {
	encoder, _ := keyframeTestTools(t)
	dir := t.TempDir()
	mp4 := filepath.Join(dir, "fast.mp4")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
		"-t", "3",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-bf", "2",
		mp4,
	)

	// Fake ffprobe that fails if invoked — proving the MP4 fast path bypassed it.
	probeScript, pids := fakeTool(t, "ffprobe")
	sm := NewStreamManager(dir, NewEncoder(encoder), NewFFProbe(probeScript), encodingTestConfig{}, fsutil.NewReadLockManager())
	t.Cleanup(sm.Shutdown)

	vf := keyframeTestVideo(mp4, 320, 180)
	index := getKeyframeIndex(t, sm, vf)
	require.Equal(t, []float64{0, 1, 2}, index.Times)
	require.Empty(t, readPIDs(t, pids), "standard MP4 must not spawn ffprobe")
}

func TestParseMP4KeyframesFallsBackOnFragmentedAndNonMP4(t *testing.T) {
	encoder, probe := keyframeTestTools(t)
	dir := t.TempDir()

	fmp4 := filepath.Join(dir, "fragmented.mp4")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30",
		"-t", "2",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "30",
		"-movflags", "frag_keyframe+empty_moov",
		fmp4,
	)
	_, err := parseMP4Keyframes(fmp4)
	require.ErrorIs(t, err, errMP4Fallback)

	// Service still indexes fragmented MP4 transparently via ffprobe fallback.
	sm := newKeyframeTestManager(t, encoder, probe)
	vf := keyframeTestVideo(fmp4, 160, 90)
	index := getKeyframeIndex(t, sm, vf)
	require.Equal(t, []float64{0, 1}, index.Times)

	mkv := filepath.Join(dir, "clip.mkv")
	runKeyframeTool(t, encoder,
		"-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30",
		"-t", "2",
		"-c:v", "libx264", "-preset", "ultrafast", "-g", "30",
		mkv,
	)
	_, err = parseMP4Keyframes(mkv)
	require.ErrorIs(t, err, errMP4Fallback)

	garbage := filepath.Join(dir, "garbage.mp4")
	require.NoError(t, os.WriteFile(garbage, []byte("not a valid mp4 container"), 0o600))
	_, err = parseMP4Keyframes(garbage)
	require.ErrorIs(t, err, errMP4Fallback)
}
