// Records the default microphone on Windows as raw 16 kHz mono 16-bit sound on standard output, until
// standard input closes. That is also how it ends when the dictation helper is killed, so it never keeps
// the microphone open alone. Built by scripts/build-dictation-helper.mts with the C# 5 compiler that
// Windows itself carries.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Microphone
{
    const int SampleRate = 16000;
    const int BufferBytes = SampleRate * 2 / 25;
    const int BufferCount = 8;
    const uint DefaultDevice = 0xFFFFFFFF;
    const uint CallbackEvent = 0x00050000;
    const uint Done = 0x00000001;

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct WaveFormat
    {
        public ushort Tag, Channels;
        public uint SamplesPerSecond, BytesPerSecond;
        public ushort BlockAlign, BitsPerSample, ExtraSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WaveHeader
    {
        public IntPtr Data;
        public uint Length, Recorded;
        public IntPtr User;
        public uint Flags, Loops;
        public IntPtr Next, Reserved;
    }

    [DllImport("winmm.dll")] static extern uint waveInGetNumDevs();
    [DllImport("winmm.dll")] static extern uint waveInOpen(out IntPtr device, uint id, ref WaveFormat format, IntPtr callback, IntPtr instance, uint flags);
    [DllImport("winmm.dll")] static extern uint waveInPrepareHeader(IntPtr device, IntPtr header, uint size);
    [DllImport("winmm.dll")] static extern uint waveInAddBuffer(IntPtr device, IntPtr header, uint size);
    [DllImport("winmm.dll")] static extern uint waveInStart(IntPtr device);
    [DllImport("winmm.dll")] static extern uint waveInReset(IntPtr device);
    [DllImport("winmm.dll")] static extern uint waveInClose(IntPtr device);
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern uint waveInGetErrorTextW(uint error, StringBuilder text, uint size);

    static readonly uint HeaderSize = (uint)Marshal.SizeOf(typeof(WaveHeader));
    static volatile bool stopping;

    static int Main()
    {
        try
        {
            Record();
            return 0;
        }
        catch (Exception error)
        {
            using (var stderr = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false))) stderr.WriteLine(error.Message);
            return 1;
        }
    }

    static void Check(uint result)
    {
        if (result == 0) return;
        var text = new StringBuilder(256);
        waveInGetErrorTextW(result, text, (uint)text.Capacity);
        throw new Exception(text.Length > 0 ? text.ToString() : "Windows sound error " + result + ".");
    }

    static void Record()
    {
        if (waveInGetNumDevs() == 0) throw new Exception("No microphone is connected.");
        var format = new WaveFormat { Tag = 1, Channels = 1, SamplesPerSecond = SampleRate, BytesPerSecond = SampleRate * 2, BlockAlign = 2, BitsPerSample = 16 };
        var signal = new AutoResetEvent(false);
        IntPtr device;
        Check(waveInOpen(out device, DefaultDevice, ref format, signal.SafeWaitHandle.DangerousGetHandle(), IntPtr.Zero, CallbackEvent));

        var headers = new IntPtr[BufferCount];
        for (var index = 0; index < BufferCount; index++)
        {
            headers[index] = Marshal.AllocHGlobal((int)HeaderSize);
            Marshal.StructureToPtr(new WaveHeader { Data = Marshal.AllocHGlobal(BufferBytes), Length = BufferBytes }, headers[index], false);
            Check(waveInPrepareHeader(device, headers[index], HeaderSize));
            Check(waveInAddBuffer(device, headers[index], HeaderSize));
        }

        new Thread(() =>
        {
            var input = Console.OpenStandardInput();
            var ignored = new byte[64];
            try { while (input.Read(ignored, 0, ignored.Length) > 0) { } }
            catch (IOException) { }
            stopping = true;
            signal.Set();
        }) { IsBackground = true }.Start();

        Check(waveInStart(device));
        var output = Console.OpenStandardOutput();
        var sound = new byte[BufferBytes];
        var next = 0;
        while (true)
        {
            signal.WaitOne();
            var last = stopping;
            // A reset hands back every buffer, the part-filled one included, so the last word is kept.
            if (last) Check(waveInReset(device));
            for (var seen = 0; seen < BufferCount; seen++)
            {
                var header = (WaveHeader)Marshal.PtrToStructure(headers[next], typeof(WaveHeader));
                if ((header.Flags & Done) == 0) break;
                Marshal.Copy(header.Data, sound, 0, (int)header.Recorded);
                output.Write(sound, 0, (int)header.Recorded);
                if (!last) Check(waveInAddBuffer(device, headers[next], HeaderSize));
                next = (next + 1) % BufferCount;
            }
            output.Flush();
            if (last) break;
        }
        waveInClose(device);
    }
}
