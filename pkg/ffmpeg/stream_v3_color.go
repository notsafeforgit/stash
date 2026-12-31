package ffmpeg

import (
	"fmt"
	"strings"

	"github.com/stashapp/stash/pkg/models"
)

// Probe tags take precedence over stored scan metadata. Older library entries
// may have no color fields; a failed probe must not discard known HDR tags.
func sourceColorMetadata(vf *models.VideoFile, probe *VideoFile) videoColorMetadata {
	color := colorMetadataFromModel(vf)
	probed := colorMetadataFromProbe(probe)
	if probed.Range != "" {
		color.Range = probed.Range
	}
	if probed.Space != "" {
		color.Space = probed.Space
	}
	if probed.Transfer != "" {
		color.Transfer = probed.Transfer
	}
	if probed.Primaries != "" {
		color.Primaries = probed.Primaries
	}
	return color
}

func (m videoColorMetadata) hlsVideoRange() string {
	switch normalizeColorTag(m.Transfer) {
	case colorTransferHLG:
		return "HLG"
	case colorTransferPQ:
		return "PQ"
	default:
		return "SDR"
	}
}

// HDR input occasionally omits the matrix/primaries/range. Restore scan/probe
// tags, using HDR defaults for missing fields. Never relabel these pixels SDR.
func hdrInputFilter(color videoColorMetadata) VideoFilter {
	transfer := colorTransferHLG
	if color.isPQ() {
		transfer = colorTransferPQ
	}
	filter := "setparams=color_trc=" + transfer
	filter += ":color_primaries=" + colorFilterToken(color.Primaries, "bt2020")
	filter += ":colorspace=" + colorFilterToken(color.Space, "bt2020nc")
	filter += ":range=" + colorFilterToken(color.Range, "limited")
	return VideoFilter(filter)
}

func colorFilterToken(value, fallback string) string {
	value = normalizeColorTag(value)
	if value == "" {
		return fallback
	}
	for _, c := range value {
		if c == '_' || c == '-' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' {
			continue
		}
		return fallback
	}
	return value
}

// H.264 HLS is the SDR compatibility variant. Keep HDR precision until after
// tone mapping, and only then feed the existing 8-bit scaler/encoder pipeline.
// Intel's VPP tonemapper handles HDR10, not HLG; use OpenCL for both transfers.
// The exact GPU chain is probed before use. Other devices use the software
// conversion while retaining their hardware encoder.
func (f *FFMpeg) hlsHDRFilter(codec VideoCodec, color videoColorMetadata, fullhw bool) (VideoFilter, bool) {
	filter := hdrInputFilter(color)
	if fullhw {
		var device string
		switch codec {
		case VideoCodecI264, VideoCodecI264C:
			device = "qsv"
		case VideoCodecV264:
			device = "vaapi"
		default:
			return "", false
		}
		filter = filter.Append("hwmap=derive_device=opencl")
		filter = filter.Append("tonemap_opencl=tonemap=mobius:format=nv12:p=bt709:t=bt709:m=bt709:r=tv")
		filter = filter.Append("hwmap=derive_device=" + device + ":reverse=1:extra_hw_frames=64")
		filter = filter.Append("format=" + device)
	} else {
		filter = f.softwareToneMapFilter(filter, color)
	}
	return f.appendHDRSideDataDelete(filter), true
}

// appendHDRSideDataDelete strips HDR metadata side data that describes the
// original signal rather than tone-mapped SDR pixels, while keeping unrelated
// side data (captions, etc.).
func (f *FFMpeg) appendHDRSideDataDelete(filter VideoFilter) VideoFilter {
	// FFmpeg before 7.1 knows these AVFrameSideDataType values from libavutil/frame.h,
	// but their sidedata filter does not expose the Dolby Vision names yet.
	// Numeric selectors remove the same data on those supported releases.
	doviRPUBuffer, doviMetadata := "DOVI_RPU_BUFFER", "DOVI_METADATA"
	if !f.version.Gteq(Version{major: 7, minor: 1}) {
		doviRPUBuffer, doviMetadata = "23", "24"
	}
	for _, kind := range []string{"MASTERING_DISPLAY_METADATA", "CONTENT_LIGHT_LEVEL", "DYNAMIC_HDR_PLUS", doviRPUBuffer, doviMetadata} {
		filter = filter.Append("sidedata=mode=delete:type=" + kind)
	}
	return filter
}

// hlsScrubHDRFilter builds a deterministic 240p HDR-to-SDR filter chain for
// V3StreamTypeHLSScrub. Unlike tonemap_opencl (which runs temporal per-frame
// peak/average detection and shifts exposure between frame 0, later frames,
// and keyframe stills), this scales to the small scrub resolution first while
// preserving 10-bit precision and applies the same static softwareToneMapFilter
// used by keyframe stills. On VAAPI fullhw, 4K decode and 10-bit downscale stay
// on the GPU so only tiny 240p frames cross to CPU for tone mapping.
func (f *FFMpeg) hlsScrubHDRFilter(codec VideoCodec, vf *models.VideoFile, maxSize int, color videoColorMetadata, fullhw bool) (VideoFilter, bool) {
	if fullhw {
		if codec != VideoCodecV264 {
			return "", false
		}
		w, h := downloadScaleDimensions(vf, maxSize)
		var filter VideoFilter
		if w > 0 && h > 0 && (w != vf.Width || h != vf.Height) {
			filter = filter.Append(fmt.Sprintf("scale_vaapi=w=%d:h=%d:format=p010", w, h))
		} else {
			filter = filter.Append("scale_vaapi=format=p010")
		}
		filter = filter.Append("hwdownload,format=p010")
		filter = prependVideoFilter(filter, hdrInputFilter(color))
		filter = f.softwareToneMapFilter(filter, color)
		filter = f.appendHDRSideDataDelete(filter)
		return prependVideoFilter(filter, f.hwFilterInit(codec, false)), true
	}

	var scale VideoFilter
	if vf.Width > 0 && vf.Height > 0 {
		scale = scale.ScaleMax(vf.Width, vf.Height, maxSize)
	} else if maxSize > 0 {
		scale = scale.ScaleDimensions(-2, maxSize)
	}
	filter := f.softwareToneMapFilter(prependVideoFilter(hdrInputFilter(color), scale), color)
	filter = f.appendHDRSideDataDelete(filter)
	return prependVideoFilter(filter, f.hwFilterInit(codec, false)), true
}

// softwareToneMapFilter appends the CPU HLG/PQ to 8-bit BT.709 conversion to
// a chain whose frames already carry their HDR tags (see hdrInputFilter).
// When Jellyfin FFmpeg's stateless SIMD tonemapx filter is available, it
// matches tonemap_opencl bit-for-bit across HLG, PQ, and Dolby Vision without
// temporal peak-detection flicker. On stock FFmpeg, zscale uses BT.2408
// reference white (npl=203 for PQ, npl=500 for HLG's 1000-nit system-gamma
// curve) so highlights are not blown out.
func (f *FFMpeg) softwareToneMapFilter(filter VideoFilter, color videoColorMetadata) VideoFilter {
	if f.SupportsFilter("tonemapx") {
		return filter.Append("tonemapx=tonemap=mobius:p=bt709:t=bt709:m=bt709:r=tv:format=yuv420p")
	}
	npl := "203"
	if !color.isPQ() {
		npl = "500"
	}
	filter = filter.Append("zscale=t=linear:npl=" + npl + ",format=gbrpf32le,zscale=p=bt709")
	filter = filter.Append("tonemap=mobius:param=0.3:desat=2")
	return filter.Append("zscale=t=bt709:m=bt709:r=limited,format=yuv420p")
}

func hlsSDRColorArgs() Args {
	return Args{"-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"}
}

// Recent ffprobe builds expose the complete RFC 6381 string, including HDR
// bit depth, transfer and primaries. Use it instead of an 8-bit guess. Only
// accept a single codec token matching this track, never playlist syntax.
func probedVideoCodecString(codec string, probe *VideoFile) string {
	if probe == nil || probe.VideoStream == nil {
		return ""
	}
	value := probe.VideoStream.MimeCodecString
	prefix := ""
	switch codec {
	case H264:
		prefix = "avc1."
	case H265, Hevc:
		// The copy muxer explicitly writes an hvc1 sample entry.
		value = strings.Replace(value, "hev1.", "hvc1.", 1)
		prefix = "hvc1."
	case "av1":
		prefix = "av01."
	case Vp9:
		prefix = "vp09."
	}
	if prefix == "" || !strings.HasPrefix(value, prefix) || len(value) > 128 {
		return ""
	}
	for _, c := range value {
		if c == '.' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' {
			continue
		}
		return ""
	}
	return value
}
