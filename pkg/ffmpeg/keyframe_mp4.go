package ffmpeg

import (
	"encoding/binary"
	"errors"
	"io"
	"os"
)

// errMP4Fallback indicates the file is not a simple non-fragmented MP4/MOV
// that can be indexed directly from its moov tables; callers fall back to
// ffprobe.
var errMP4Fallback = errors.New("mp4 keyframe index requires ffprobe fallback")

// Cap in-memory moov reads so corrupt or adversarial files cannot exhaust RAM.
const maxMP4MoovSize = 64 << 20

type mp4STTS struct {
	count uint32
	delta uint32
}

type mp4CTTS struct {
	count  uint32
	offset int64
}

type mp4SampleDesc struct {
	codec    string
	color    videoColorMetadata
	hasColr  bool
	bitDepth int
}

type mp4VideoTrack struct {
	timescale  uint32
	stts       []mp4STTS
	ctts       []mp4CTTS
	stss       []uint32
	hasSTSS    bool
	editOffset int64
	sampleDesc mp4SampleDesc
}

// parseMP4Keyframes reads the video keyframe index and container color tags
// directly from an MP4/MOV moov atom without spawning ffprobe. Returns
// errMP4Fallback for non-MP4 containers, fragmented files, multi-segment edit
// lists, or 10-bit/HDR-capable bitstreams lacking container colr tags.
func parseMP4Keyframes(path string) (*keyframeIndex, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	fileSize := info.Size()
	if fileSize < 16 {
		return nil, errMP4Fallback
	}

	moovData, err := readMP4Moov(f, fileSize)
	if err != nil {
		return nil, err
	}

	return parseMP4Moov(moovData)
}

// readMP4Moov scans top-level ISO-BMFF boxes (seeking past mdat payloads) and
// returns the raw payload of the first moov box.
func readMP4Moov(f *os.File, fileSize int64) ([]byte, error) {
	var header [16]byte
	var offset int64
	seenContainerBox := false

	for offset+8 <= fileSize {
		if _, err := f.ReadAt(header[:8], offset); err != nil {
			return nil, errMP4Fallback
		}
		size32 := binary.BigEndian.Uint32(header[0:4])
		boxType := string(header[4:8])

		var boxSize int64
		var headerSize int64 = 8
		switch size32 {
		case 0:
			boxSize = fileSize - offset
		case 1:
			if offset+16 > fileSize {
				return nil, errMP4Fallback
			}
			if _, err := f.ReadAt(header[8:16], offset+8); err != nil {
				return nil, errMP4Fallback
			}
			large := binary.BigEndian.Uint64(header[8:16])
			if large < 16 || large > uint64(fileSize-offset) {
				return nil, errMP4Fallback
			}
			boxSize = int64(large)
			headerSize = 16
		default:
			boxSize = int64(size32)
			if boxSize < 8 || offset+boxSize > fileSize {
				return nil, errMP4Fallback
			}
		}

		switch boxType {
		case "ftyp", "moov", "mdat", "free", "skip", "wide", "pnot", "uuid", "meta", "pdin":
			seenContainerBox = true
		default:
			if !seenContainerBox {
				return nil, errMP4Fallback
			}
		}

		if boxType == "moov" {
			payloadSize := boxSize - headerSize
			if payloadSize <= 0 || payloadSize > maxMP4MoovSize {
				return nil, errMP4Fallback
			}
			data := make([]byte, payloadSize)
			if _, err := io.ReadFull(io.NewSectionReader(f, offset+headerSize, payloadSize), data); err != nil {
				return nil, errMP4Fallback
			}
			return data, nil
		}

		offset += boxSize
	}

	return nil, errMP4Fallback
}

type mp4Box struct {
	typ     string
	payload []byte
}

func iterMP4Boxes(data []byte, fn func(box mp4Box) error) error {
	for offset := 0; offset+8 <= len(data); {
		size32 := binary.BigEndian.Uint32(data[offset : offset+4])
		boxType := string(data[offset+4 : offset+8])

		var boxSize int
		headerSize := 8
		switch size32 {
		case 0:
			boxSize = len(data) - offset
		case 1:
			if offset+16 > len(data) {
				return errMP4Fallback
			}
			large := binary.BigEndian.Uint64(data[offset+8 : offset+16])
			if large < 16 || large > uint64(len(data)-offset) {
				return errMP4Fallback
			}
			boxSize = int(large)
			headerSize = 16
		default:
			boxSize = int(size32)
			if boxSize < 8 || offset+boxSize > len(data) {
				return errMP4Fallback
			}
		}

		if err := fn(mp4Box{typ: boxType, payload: data[offset+headerSize : offset+boxSize]}); err != nil {
			return err
		}
		offset += boxSize
	}
	return nil
}

func parseMP4Moov(moov []byte) (*keyframeIndex, error) {
	var movieTimescale uint32
	var videoTrack *mp4VideoTrack
	hasOtherTrack := false

	err := iterMP4Boxes(moov, func(box mp4Box) error {
		switch box.typ {
		case "mvex":
			// Fragmented MP4: keyframes live in moof/trun boxes outside moov.
			return errMP4Fallback
		case "mvhd":
			ts, err := parseMP4Timescale(box.payload)
			if err != nil {
				return err
			}
			movieTimescale = ts
		case "trak":
			handler, track, err := parseMP4Trak(box.payload)
			if err != nil {
				return err
			}
			if handler == "vide" {
				if videoTrack == nil {
					videoTrack = track
				} else {
					hasOtherTrack = true
				}
			} else if handler != "" {
				hasOtherTrack = true
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if movieTimescale == 0 || videoTrack == nil || videoTrack.timescale == 0 || len(videoTrack.stts) == 0 {
		return nil, errMP4Fallback
	}
	if !mp4ColorSafeWithoutProbe(videoTrack.sampleDesc) {
		return nil, errMP4Fallback
	}

	times, startSec, err := computeMP4KeyframeTimes(videoTrack, hasOtherTrack)
	if err != nil {
		return nil, err
	}
	return newKeyframeIndex(times, startSec, videoTrack.sampleDesc.color)
}

func parseMP4Timescale(payload []byte) (uint32, error) {
	if len(payload) < 16 {
		return 0, errMP4Fallback
	}
	switch payload[0] {
	case 0:
		ts := binary.BigEndian.Uint32(payload[12:16])
		if ts == 0 {
			return 0, errMP4Fallback
		}
		return ts, nil
	case 1:
		if len(payload) < 24 {
			return 0, errMP4Fallback
		}
		ts := binary.BigEndian.Uint32(payload[20:24])
		if ts == 0 {
			return 0, errMP4Fallback
		}
		return ts, nil
	default:
		return 0, errMP4Fallback
	}
}

func parseMP4Trak(trak []byte) (string, *mp4VideoTrack, error) {
	var handler string
	var mdiaPayload []byte
	var editOffset int64
	hasEdit := false

	err := iterMP4Boxes(trak, func(box mp4Box) error {
		switch box.typ {
		case "edts":
			return iterMP4Boxes(box.payload, func(child mp4Box) error {
				if child.typ != "elst" {
					return nil
				}
				offset, ok, err := parseMP4SimpleELST(child.payload)
				if err != nil {
					return err
				}
				if ok {
					editOffset = offset
					hasEdit = true
				}
				return nil
			})
		case "mdia":
			mdiaPayload = box.payload
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if len(mdiaPayload) == 0 {
		return "", nil, nil
	}

	var timescale uint32
	var minfPayload []byte
	err = iterMP4Boxes(mdiaPayload, func(box mp4Box) error {
		switch box.typ {
		case "hdlr":
			if len(box.payload) < 12 {
				return errMP4Fallback
			}
			handler = string(box.payload[8:12])
		case "mdhd":
			ts, err := parseMP4Timescale(box.payload)
			if err != nil {
				return err
			}
			timescale = ts
		case "minf":
			minfPayload = box.payload
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if handler != "vide" {
		return handler, nil, nil
	}
	if timescale == 0 || len(minfPayload) == 0 {
		return "", nil, errMP4Fallback
	}

	track := &mp4VideoTrack{
		timescale: timescale,
	}
	if hasEdit {
		track.editOffset = editOffset
	}

	var stblPayload []byte
	err = iterMP4Boxes(minfPayload, func(box mp4Box) error {
		if box.typ == "stbl" {
			stblPayload = box.payload
		}
		return nil
	})
	if err != nil || len(stblPayload) == 0 {
		return "", nil, errMP4Fallback
	}

	err = iterMP4Boxes(stblPayload, func(box mp4Box) error {
		switch box.typ {
		case "stts":
			entries, err := parseMP4STTS(box.payload)
			if err != nil {
				return err
			}
			track.stts = entries
		case "ctts":
			entries, err := parseMP4CTTS(box.payload)
			if err != nil {
				return err
			}
			track.ctts = entries
		case "stss":
			entries, err := parseMP4STSS(box.payload)
			if err != nil {
				return err
			}
			track.stss = entries
			track.hasSTSS = true
		case "stsd":
			desc, err := parseMP4STSD(box.payload)
			if err != nil {
				return err
			}
			track.sampleDesc = desc
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	return handler, track, nil
}

// parseMP4SimpleELST accepts empty edit lists or a single normal-speed edit
// with non-negative media_time (the standard B-frame / AAC priming offset).
// Complex multi-entry or delayed edit lists fall back to ffprobe.
func parseMP4SimpleELST(payload []byte) (int64, bool, error) {
	if len(payload) < 8 {
		return 0, false, errMP4Fallback
	}
	version := payload[0]
	count := binary.BigEndian.Uint32(payload[4:8])
	if count == 0 {
		return 0, false, nil
	}
	if count > 1 {
		return 0, false, errMP4Fallback
	}
	var mediaTime int64
	var rateInt int16
	var rateFrac int16
	switch version {
	case 0:
		if len(payload) < 20 {
			return 0, false, errMP4Fallback
		}
		mediaTime = int64(int32(binary.BigEndian.Uint32(payload[12:16])))
		rateInt = int16(binary.BigEndian.Uint16(payload[16:18]))
		rateFrac = int16(binary.BigEndian.Uint16(payload[18:20]))
	case 1:
		if len(payload) < 28 {
			return 0, false, errMP4Fallback
		}
		mediaTime = int64(binary.BigEndian.Uint64(payload[16:24]))
		rateInt = int16(binary.BigEndian.Uint16(payload[24:26]))
		rateFrac = int16(binary.BigEndian.Uint16(payload[26:28]))
	default:
		return 0, false, errMP4Fallback
	}
	if mediaTime < 0 || rateInt != 1 || rateFrac != 0 {
		return 0, false, errMP4Fallback
	}
	return mediaTime, true, nil
}

func parseMP4STTS(payload []byte) ([]mp4STTS, error) {
	if len(payload) < 8 {
		return nil, errMP4Fallback
	}
	count := binary.BigEndian.Uint32(payload[4:8])
	if uint64(count)*8 > uint64(len(payload)-8) {
		return nil, errMP4Fallback
	}
	entries := make([]mp4STTS, count)
	for i := range entries {
		off := 8 + i*8
		entries[i] = mp4STTS{
			count: binary.BigEndian.Uint32(payload[off : off+4]),
			delta: binary.BigEndian.Uint32(payload[off+4 : off+8]),
		}
	}
	return entries, nil
}

func parseMP4CTTS(payload []byte) ([]mp4CTTS, error) {
	if len(payload) < 8 {
		return nil, errMP4Fallback
	}
	version := payload[0]
	count := binary.BigEndian.Uint32(payload[4:8])
	if uint64(count)*8 > uint64(len(payload)-8) {
		return nil, errMP4Fallback
	}
	entries := make([]mp4CTTS, count)
	for i := range entries {
		off := 8 + i*8
		sampleCount := binary.BigEndian.Uint32(payload[off : off+4])
		rawOffset := binary.BigEndian.Uint32(payload[off+4 : off+8])
		var offset int64
		switch version {
		case 0:
			// Legacy QuickTime files occasionally pack signed negative offsets
			// into version 0 ctts; defer those to ffprobe's heuristic.
			if rawOffset > 1<<30 {
				return nil, errMP4Fallback
			}
			offset = int64(rawOffset)
		case 1:
			offset = int64(int32(rawOffset))
		default:
			return nil, errMP4Fallback
		}
		entries[i] = mp4CTTS{count: sampleCount, offset: offset}
	}
	return entries, nil
}

func parseMP4STSS(payload []byte) ([]uint32, error) {
	if len(payload) < 8 {
		return nil, errMP4Fallback
	}
	count := binary.BigEndian.Uint32(payload[4:8])
	if count == 0 || uint64(count)*4 > uint64(len(payload)-8) {
		return nil, errMP4Fallback
	}
	entries := make([]uint32, count)
	for i := range entries {
		off := 8 + i*4
		entries[i] = binary.BigEndian.Uint32(payload[off : off+4])
	}
	return entries, nil
}

func parseMP4STSD(payload []byte) (mp4SampleDesc, error) {
	// FullBox (4) + entry_count (4) + sample entry header (8) + visual fields (78).
	if len(payload) < 8 {
		return mp4SampleDesc{}, errMP4Fallback
	}
	count := binary.BigEndian.Uint32(payload[4:8])
	if count == 0 {
		return mp4SampleDesc{}, errMP4Fallback
	}
	var desc mp4SampleDesc
	found := false
	err := iterMP4Boxes(payload[8:], func(entry mp4Box) error {
		if found {
			return nil
		}
		found = true
		desc.codec = entry.typ
		// VisualSampleEntry fixed body is 78 bytes before child boxes.
		if len(entry.payload) < 78 {
			return nil
		}
		return iterMP4Boxes(entry.payload[78:], func(child mp4Box) error {
			switch child.typ {
			case "colr":
				if color, ok := parseMP4Colr(child.payload); ok {
					desc.color = color
					desc.hasColr = true
				}
			case "avcC":
				if len(child.payload) >= 2 {
					switch child.payload[1] {
					case 110, 122, 244:
						desc.bitDepth = 10
					default:
						desc.bitDepth = 8
					}
				}
			case "hvcC":
				// HEVCDecoderConfigurationRecord: byte 16 lower 3 bits are bitDepthLumaMinus8.
				if len(child.payload) >= 17 {
					desc.bitDepth = int(child.payload[16]&0x07) + 8
				}
			case "av1C":
				// AV1CodecConfigurationRecord: byte 2 bit 6 = high_bitdepth, bit 5 = twelve_bit.
				if len(child.payload) >= 3 {
					high := (child.payload[2] & 0x40) != 0
					twelve := (child.payload[2] & 0x20) != 0
					switch {
					case high && twelve:
						desc.bitDepth = 12
					case high:
						desc.bitDepth = 10
					default:
						desc.bitDepth = 8
					}
				}
			case "vpcC":
				// FullBox (4) + profile (1) + level (1) + (bitDepth<<4 | chroma<<1 | fullRange) (1).
				if len(child.payload) >= 7 {
					desc.bitDepth = int(child.payload[6] >> 4)
				}
			}
			return nil
		})
	})
	if err != nil {
		return mp4SampleDesc{}, err
	}
	return desc, nil
}

func parseMP4Colr(payload []byte) (videoColorMetadata, bool) {
	if len(payload) < 10 {
		return videoColorMetadata{}, false
	}
	colourType := string(payload[0:4])
	if colourType != "nclx" && colourType != "nclc" {
		return videoColorMetadata{}, false
	}
	primaries := binary.BigEndian.Uint16(payload[4:6])
	transfer := binary.BigEndian.Uint16(payload[6:8])
	matrix := binary.BigEndian.Uint16(payload[8:10])
	color := videoColorMetadata{
		Primaries: cicpColorPrimaries(primaries),
		Transfer:  cicpColorTransfer(transfer),
		Space:     cicpColorMatrix(matrix),
	}
	if colourType == "nclx" && len(payload) >= 11 {
		if (payload[10] & 0x80) != 0 {
			color.Range = "pc"
		} else {
			color.Range = "tv"
		}
	}
	return color, true
}

func cicpColorPrimaries(code uint16) string {
	switch code {
	case 1:
		return "bt709"
	case 4:
		return "bt470m"
	case 5:
		return "bt470bg"
	case 6:
		return "smpte170m"
	case 7:
		return "smpte240m"
	case 8:
		return "film"
	case 9:
		return "bt2020"
	case 10:
		return "smpte428"
	case 11:
		return "smpte431"
	case 12:
		return "smpte432"
	default:
		return ""
	}
}

func cicpColorTransfer(code uint16) string {
	switch code {
	case 1:
		return "bt709"
	case 4:
		return "gamma22"
	case 5:
		return "gamma28"
	case 6:
		return "smpte170m"
	case 7:
		return "smpte240m"
	case 8:
		return "linear"
	case 13:
		return "iec61966-2-1"
	case 14:
		return "bt2020-10"
	case 15:
		return "bt2020-12"
	case 16:
		return colorTransferPQ
	case 18:
		return colorTransferHLG
	default:
		return ""
	}
}

func cicpColorMatrix(code uint16) string {
	switch code {
	case 0:
		return "gbr"
	case 1:
		return "bt709"
	case 4:
		return "fcc"
	case 5:
		return "bt470bg"
	case 6:
		return "smpte170m"
	case 7:
		return "smpte240m"
	case 9:
		return "bt2020nc"
	case 10:
		return "bt2020c"
	case 12:
		return "chroma-derived-nc"
	case 13:
		return "chroma-derived-c"
	case 14:
		return "ictcp"
	default:
		return ""
	}
}

// mp4ColorSafeWithoutProbe ensures we never miss bitstream-only HDR metadata
// (SPS/VUI/OBU) when a 10-bit or HDR-capable codec omits a container colr box.
func mp4ColorSafeWithoutProbe(desc mp4SampleDesc) bool {
	if desc.hasColr && desc.color.Transfer != "" {
		return true
	}
	if desc.bitDepth > 8 {
		return false
	}
	switch desc.codec {
	case "avc1", "avc3", "mp4v":
		return true
	case "hvc1", "hev1", "av01", "vp09":
		// Only skip ffprobe if codec config explicitly confirmed 8-bit.
		return desc.bitDepth == 8
	default:
		return false
	}
}

func computeMP4KeyframeTimes(track *mp4VideoTrack, hasOtherTrack bool) ([]float64, float64, error) {
	var totalSamples uint64
	for _, entry := range track.stts {
		totalSamples += uint64(entry.count)
	}
	if totalSamples == 0 {
		return nil, 0, errMP4Fallback
	}

	sttsIdx := 0
	var sttsRem uint32
	if len(track.stts) > 0 {
		sttsRem = track.stts[0].count
	}
	cttsIdx := 0
	var cttsRem uint32
	if len(track.ctts) > 0 {
		cttsRem = track.ctts[0].count
	}

	var curSample uint64 // 0-based sample index
	var curDTS int64

	// advanceTo moves cursors to 0-based target sample index, returning its
	// (dts, cttsOffset). Runs in O(stts/ctts runs) rather than O(samples).
	advanceTo := func(target uint64) (int64, int64, error) {
		if target < curSample || target >= totalSamples {
			return 0, 0, errMP4Fallback
		}
		need := target - curSample
		for need > 0 {
			for sttsRem == 0 {
				sttsIdx++
				if sttsIdx >= len(track.stts) {
					return 0, 0, errMP4Fallback
				}
				sttsRem = track.stts[sttsIdx].count
			}
			step := min(need, uint64(sttsRem))
			curDTS += int64(step) * int64(track.stts[sttsIdx].delta)
			sttsRem -= uint32(step)
			need -= step
		}
		if len(track.ctts) > 0 {
			cttsNeed := target - curSample
			for cttsNeed > 0 {
				for cttsRem == 0 {
					cttsIdx++
					if cttsIdx >= len(track.ctts) {
						return 0, 0, errMP4Fallback
					}
					cttsRem = track.ctts[cttsIdx].count
				}
				step := min(cttsNeed, uint64(cttsRem))
				cttsRem -= uint32(step)
				cttsNeed -= step
			}
		}
		curSample = target

		var cttsOffset int64
		if len(track.ctts) > 0 {
			for cttsRem == 0 {
				cttsIdx++
				if cttsIdx >= len(track.ctts) {
					return 0, 0, errMP4Fallback
				}
				cttsRem = track.ctts[cttsIdx].count
			}
			cttsOffset = track.ctts[cttsIdx].offset
		}
		return curDTS, cttsOffset, nil
	}

	firstDTS, firstCTTS, err := advanceTo(0)
	if err != nil {
		return nil, 0, err
	}
	firstPTS := firstDTS + firstCTTS - track.editOffset
	if firstPTS != 0 && hasOtherTrack {
		// Video track starts off-zero relative to other tracks; let ffprobe
		// reconcile container start_time across all streams.
		return nil, 0, errMP4Fallback
	}
	startSec := float64(firstPTS) / float64(track.timescale)
	invTimescale := 1.0 / float64(track.timescale)

	if !track.hasSTSS {
		// No stss box: every sample is a sync sample (all-intra).
		// Cap raw slice size before newKeyframeIndex thins it.
		if totalSamples > 500_000 {
			return nil, 0, errMP4Fallback
		}
		times := make([]float64, 0, totalSamples)
		for sample := uint64(0); sample < totalSamples; sample++ {
			dts, cttsOff, err := advanceTo(sample)
			if err != nil {
				return nil, 0, err
			}
			times = append(times, float64(dts+cttsOff-track.editOffset)*invTimescale)
		}
		return times, startSec, nil
	}

	times := make([]float64, 0, len(track.stss))
	var prevSample uint32
	for _, sampleNum := range track.stss {
		if sampleNum == 0 || sampleNum < prevSample {
			return nil, 0, errMP4Fallback
		}
		prevSample = sampleNum
		dts, cttsOff, err := advanceTo(uint64(sampleNum - 1))
		if err != nil {
			return nil, 0, err
		}
		times = append(times, float64(dts+cttsOff-track.editOffset)*invTimescale)
	}
	return times, startSec, nil
}
