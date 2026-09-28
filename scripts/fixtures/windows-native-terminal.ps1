param([Parameter(Mandatory=$true)][string]$Executable)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class SapilumeNativeTerminal {
  [StructLayout(LayoutKind.Sequential)] struct Coord { public short X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct StartupInfo {
    public int cb; public string reserved, desktop, title;
    public int x,y,xSize,ySize,xChars,yChars,fill,flags;
    public short show,reservedBytes; public IntPtr reservedData,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx { public StartupInfo info; public IntPtr attributes; }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process,thread; public int pid,tid; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,IntPtr attributes,int size);
  [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(Coord size,IntPtr input,IntPtr output,uint flags,out IntPtr console);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr console);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder command,IntPtr processAttributes,IntPtr threadAttributes,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupInfoEx startup,out ProcessInfo process);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }

  public static int Run(string executable) {
    IntPtr inputRead=IntPtr.Zero,inputWrite=IntPtr.Zero,outputRead=IntPtr.Zero,outputWrite=IntPtr.Zero,console=IntPtr.Zero,attributes=IntPtr.Zero;
    ProcessInfo process=new ProcessInfo();
    FileStream input=null,output=null;
    try {
      Check(CreatePipe(out inputRead,out inputWrite,IntPtr.Zero,0));
      Check(CreatePipe(out outputRead,out outputWrite,IntPtr.Zero,0));
      int status=CreatePseudoConsole(new Coord { X=120,Y=40 },inputRead,outputWrite,0,out console);
      if (status!=0) Marshal.ThrowExceptionForHR(status);
      CloseHandle(inputRead); inputRead=IntPtr.Zero;
      CloseHandle(outputWrite); outputWrite=IntPtr.Zero;
      IntPtr size=IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
      attributes=Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(attributes,1,0,ref size));
      Check(UpdateProcThreadAttribute(attributes,0,(IntPtr)0x00020016,console,(IntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero));
      StartupInfoEx startup=new StartupInfoEx();
      startup.info.cb=Marshal.SizeOf(typeof(StartupInfoEx)); startup.attributes=attributes;
      // Explicit null standard handles prevent inheritance of the host's pipes;
      // ConPTY then supplies real console handles to the interactive native CLI.
      startup.info.flags=0x00000100;
      // Executable is passed separately; these fixed arguments contain no shell input.
      string debugFile=Environment.GetEnvironmentVariable("SAPILUME_NATIVE_DEBUG_FILE");
      Check(CreateProcess(executable,new StringBuilder("\""+executable+"\" --no-chrome --tools \"\" --debug-file \""+debugFile+"\""),IntPtr.Zero,IntPtr.Zero,false,0x00080000,IntPtr.Zero,Environment.CurrentDirectory,ref startup,out process));
      input=new FileStream(new SafeFileHandle(inputWrite,true),FileAccess.Write); inputWrite=IntPtr.Zero;
      output=new FileStream(new SafeFileHandle(outputRead,true),FileAccess.Read); outputRead=IntPtr.Zero;
      FileStream inputStream=input,outputStream=output;
      var readOutput=new Thread(()=> {
        try {
          var destination=Console.OpenStandardOutput(); var buffer=new byte[1024]; int count;
          while ((count=outputStream.Read(buffer,0,buffer.Length))>0) { destination.Write(buffer,0,count); destination.Flush(); }
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
      });
      readOutput.IsBackground=true; readOutput.Start();
      var writeInput=new Thread(()=> {
        try {
          // The fixture owns a byte pipe for terminal key input.
          using (var source=new NamedPipeClientStream(".",Environment.GetEnvironmentVariable("SAPILUME_NATIVE_INPUT_PIPE"),PipeDirection.In)) {
            source.Connect(5000);
            var buffer=new byte[1024]; int count;
            while ((count=source.Read(buffer,0,buffer.Length))>0) { inputStream.Write(buffer,0,count); inputStream.Flush(); }
          }
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
      });
      writeInput.IsBackground=true; writeInput.Start();
      if (WaitForSingleObject(process.process,60000)!=0) { TerminateProcess(process.process,124); WaitForSingleObject(process.process,5000); return 124; }
      uint code; Check(GetExitCodeProcess(process.process,out code));
      return unchecked((int)code);
    } finally {
      if (console!=IntPtr.Zero) ClosePseudoConsole(console);
      if (input!=null) input.Dispose(); if (output!=null) output.Dispose();
      if (attributes!=IntPtr.Zero) { DeleteProcThreadAttributeList(attributes); Marshal.FreeHGlobal(attributes); }
      foreach (IntPtr handle in new [] { inputRead,inputWrite,outputRead,outputWrite,process.thread,process.process }) if (handle!=IntPtr.Zero) CloseHandle(handle);
    }
  }
}
'@
exit [SapilumeNativeTerminal]::Run($Executable)
