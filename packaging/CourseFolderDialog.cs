using System;
using System.Runtime.InteropServices;

// .NET Framework 4.8 does not provide the modern OpenFolderDialog. Use the
// system dialog directly so the address bar, search and pinned folders work.
static class CourseFolderDialog
{
    const uint NoChangeDir = 0x8, PickFolders = 0x20, ForceFileSystem = 0x40;
    const uint PathMustExist = 0x800, DontAddToRecent = 0x02000000;
    const uint FileSystemPath = 0x80058000; // SIGDN_FILESYSPATH
    const int Cancelled = unchecked((int)0x800704C7);

    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    class FileOpenDialog { }

    // The inherited IModalWindow and IFileDialog slots must be in vtable order.
    [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr types);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint flags);
        void GetOptions(out uint flags);
        void SetDefaultFolder(IShellItem item);
        void SetFolder(IShellItem item);
        void GetFolder(out IShellItem item);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint format, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    public static string Show(IntPtr owner, bool english)
    {
        var dialog = (IFileOpenDialog)new FileOpenDialog();
        IShellItem folder = null;
        try {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | PickFolders | ForceFileSystem | PathMustExist |
                              NoChangeDir | DontAddToRecent);
            dialog.SetTitle(english ? "Choose a course folder" : "选择课程资料文件夹");
            int result = dialog.Show(owner);
            if (result == Cancelled) return null;
            Marshal.ThrowExceptionForHR(result);
            dialog.GetResult(out folder);
            string path;
            folder.GetDisplayName(FileSystemPath, out path);
            if (String.IsNullOrWhiteSpace(path)) throw new COMException("Missing file system path");
            return path;
        }
        finally {
            if (folder != null) Marshal.ReleaseComObject(folder);
            Marshal.ReleaseComObject(dialog);
        }
    }
}
