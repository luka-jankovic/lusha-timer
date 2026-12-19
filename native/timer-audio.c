// The menu bar timer's alarm must be heard (src/main/timer-alarm-volume.ts decides how loud). Part of the timer helper
// (native/timer-helper.m): reports where the Mac's sound goes, how loud, and whether a microphone is in use (a call),
// and sets the volume of the current output when asked. It records nothing and opens no microphone. lusha_audio_report
// -> {"device":N,"transport":"speakers","volume":0.40,"muted":false,"micInUse":false} lusha_audio_set -> sets volume
// and mute on DEVICE only if it is still the output, then reports
#include <AudioToolbox/AudioServices.h>
#include <CoreAudio/CoreAudio.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int lusha_audio_report(char *out, size_t size);
int lusha_audio_set(unsigned wanted, double volume, int muted_flag, char *out, size_t size);

static AudioObjectPropertyAddress address(AudioObjectPropertySelector selector, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress result = {selector, scope, kAudioObjectPropertyElementMain};
    return result;
}

static int read_value(AudioObjectID object, AudioObjectPropertySelector selector, AudioObjectPropertyScope scope, void *value, UInt32 size) {
    AudioObjectPropertyAddress where = address(selector, scope);
    if (!AudioObjectHasProperty(object, &where)) return 0;
    UInt32 length = size;
    return AudioObjectGetPropertyData(object, &where, 0, NULL, &length, value) == noErr && length == size;
}

static AudioObjectID default_output(void) {
    AudioObjectID device = kAudioObjectUnknown;
    read_value(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, &device, sizeof device);
    return device;
}

static UInt32 stream_count(AudioObjectID device, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress where = address(kAudioDevicePropertyStreams, scope);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(device, &where, 0, NULL, &size) != noErr) return 0;
    return size / sizeof(AudioStreamID);
}

static UInt32 first_stream_terminal(AudioObjectID device) {
    AudioObjectPropertyAddress where = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput);
    AudioStreamID streams[16];
    UInt32 size = sizeof streams, terminal = 0;
    if (AudioObjectGetPropertyData(device, &where, 0, NULL, &size, streams) != noErr || size < sizeof(AudioStreamID)) return 0;
    read_value(streams[0], kAudioStreamPropertyTerminalType, kAudioObjectPropertyScopeGlobal, &terminal, sizeof terminal);
    return terminal;
}

// speakers: the Mac's own speakers. headphones: wired headphones. bluetooth: headphones or a speaker over Bluetooth.
static const char *transport_name(AudioObjectID device) {
    UInt32 transport = 0, source = 0;
    read_value(device, kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal, &transport, sizeof transport);
    if (transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE) return "bluetooth";
    if (transport != kAudioDeviceTransportTypeBuiltIn) return "other";
    if (read_value(device, kAudioDevicePropertyDataSource, kAudioObjectPropertyScopeOutput, &source, sizeof source)) {
        if (source == 'ispk') return "speakers";
        if (source == 'hdpn') return "headphones";
    }
    UInt32 terminal = first_stream_terminal(device);
    if (terminal == kAudioStreamTerminalTypeSpeaker || terminal == 0x301) return "speakers";
    // Not sure: treated as headphones, so the alarm never plays at full volume into someone's ears.
    return "headphones";
}

// A microphone in use by any program (a call, a recording, dictation).
static int mic_in_use(void) {
    AudioObjectPropertyAddress where = address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &where, 0, NULL, &size) != noErr || size == 0) return 0;
    AudioObjectID *devices = malloc(size);
    if (!devices) return 0;
    int used = 0;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &where, 0, NULL, &size, devices) == noErr) {
        for (UInt32 index = 0; index < size / sizeof(AudioObjectID) && !used; index++) {
            UInt32 running = 0;
            if (stream_count(devices[index], kAudioObjectPropertyScopeInput) == 0) continue;
            if (read_value(devices[index], kAudioDevicePropertyDeviceIsRunningSomewhere, kAudioObjectPropertyScopeGlobal, &running, sizeof running) && running) used = 1;
        }
    }
    free(devices);
    return used;
}

static int report(char *out, size_t size) {
    AudioObjectID device = default_output();
    if (device == kAudioObjectUnknown) return 2;
    Float32 volume = -1;
    UInt32 muted = 0;
    read_value(device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioObjectPropertyScopeOutput, &volume, sizeof volume);
    read_value(device, kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput, &muted, sizeof muted);
    snprintf(out, size, "{\"device\":%u,\"transport\":\"%s\",\"volume\":%.4f,\"muted\":%s,\"micInUse\":%s}",
             (unsigned)device, transport_name(device), volume < 0 ? -1.0 : (double)volume, muted ? "true" : "false", mic_in_use() ? "true" : "false");
    return 0;
}

int lusha_audio_report(char *out, size_t size) { return report(out, size); }

int lusha_audio_set(unsigned wanted, double volume, int muted_flag, char *out, size_t size) {
    if (volume < 0 || volume > 1) return 3;
    AudioObjectID device = default_output();
    // The output changed meanwhile (headphones plugged in or out): nothing is touched.
    if (device == kAudioObjectUnknown || device != (AudioObjectID)wanted) return 4;
    Float32 level = (Float32)volume;
    UInt32 muted = muted_flag ? 1 : 0;
    AudioObjectPropertyAddress where = address(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioObjectPropertyScopeOutput);
    Boolean settable = false;
    if (AudioObjectHasProperty(device, &where) && AudioObjectIsPropertySettable(device, &where, &settable) == noErr && settable)
        AudioObjectSetPropertyData(device, &where, 0, NULL, sizeof level, &level);
    where = address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput);
    settable = false;
    if (AudioObjectHasProperty(device, &where) && AudioObjectIsPropertySettable(device, &where, &settable) == noErr && settable)
        AudioObjectSetPropertyData(device, &where, 0, NULL, sizeof muted, &muted);
    return report(out, size);
}
