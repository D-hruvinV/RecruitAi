"use client";

import { useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useDropzone } from "react-dropzone";
import { useAuth } from "@/providers/auth-provider";
import { apiUpload } from "@/lib/api";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { toast } from "sonner";
import { useWebSocket } from "@/providers/websocket-provider";
import {
  Upload as UploadIcon,
  FileText,
  Loader2,
  CheckCircle2,
  XCircle,
  Users,
  Wifi,
  WifiOff,
} from "lucide-react";

type FileStatus = "pending" | "uploading" | "success" | "error";

interface FileProgress {
  name: string;
  status: FileStatus;
  error?: string;
}

export default function UploadPage() {
  const { user, isLoading: authLoading } = useAuth();
  const router = useRouter();
  const { isConnected, candidateCount } = useWebSocket();
  const [fileProgress, setFileProgress] = useState<FileProgress[]>([]);
  const [uploading, setUploading] = useState(false);

  if (!authLoading && !user) {
    router.push("/login");
    return null;
  }

  const onDrop = useCallback(
    async (files: File[]) => {
      if (!files.length) return;

      const initial: FileProgress[] = files.map((f) => ({
        name: f.name,
        status: "pending",
      }));
      setFileProgress(initial);
      setUploading(true);

      const uploadFile = async (file: File, index: number) => {
        setFileProgress((prev) =>
          prev.map((p, i) => (i === index ? { ...p, status: "uploading" } : p))
        );
        try {
          const fd = new FormData();
          fd.append("file", file);
          await apiUpload("/api/ingest/upload", fd);
          setFileProgress((prev) =>
            prev.map((p, i) => (i === index ? { ...p, status: "success" } : p))
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Upload failed";
          setFileProgress((prev) =>
            prev.map((p, i) =>
              i === index ? { ...p, status: "error", error: msg } : p
            )
          );
        }
      };

      await Promise.all(files.map((file, idx) => uploadFile(file, idx)));

      setUploading(false);
      toast.success(`Processed ${files.length} file(s)`);
    },
    []
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      "application/pdf": [".pdf"],
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
    },
    maxSize: 10 * 1024 * 1024,
    multiple: true,
    disabled: uploading,
  });

  return (
    <div className="flex min-h-screen bg-background">
      <Sidebar />
      <div className="flex flex-1 flex-col pl-[220px]">
        <Topbar />
        <main className="flex-1 p-8 glass-mesh">
          <div className="mb-5 flex items-center justify-between">
            <h1 className="font-[family-name:var(--font-display)] text-xl font-semibold tracking-tight">Upload Resumes</h1>
            <div className="flex items-center gap-4">
              {candidateCount > 0 && (
                <div className="flex items-center gap-2 rounded-lg border bg-green-50 px-3 py-1.5 text-sm font-medium text-green-700 dark:bg-green-950/30 dark:text-green-400">
                  <Users className="size-4" />
                  <span>{candidateCount} ingested this session</span>
                </div>
              )}
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {isConnected ? (
                  <>
                    <Wifi className="size-3.5 text-green-500" />
                    <span>Live</span>
                  </>
                ) : (
                  <>
                    <WifiOff className="size-3.5 text-red-400" />
                    <span>Offline</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <Card className="max-w-3xl">
            <CardHeader>
              <CardTitle>Resume Upload</CardTitle>
              <CardDescription>
                Drag and drop PDF or DOCX files (max 10 MB each, up to 20 at a time)
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div
                {...getRootProps()}
                className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-10 backdrop-blur-sm transition-all cursor-pointer ${
                  isDragActive
                    ? "border-terra/40 bg-terra/5"
                    : "border-white/50 bg-white/20 hover:border-terra/30 hover:bg-white/40"
                } ${uploading ? "pointer-events-none opacity-60" : ""}`}
              >
                <input {...getInputProps()} />
                {uploading ? (
                  <Loader2 className="size-8 animate-spin text-muted-foreground" />
                ) : (
                  <UploadIcon className="size-8 text-muted-foreground" />
                )}
                <p className="text-sm text-muted-foreground text-center">
                  {isDragActive
                    ? "Drop files here..."
                    : uploading
                      ? "Processing..."
                      : "Drag files here or click to browse"}
                </p>
                <p className="text-xs text-muted-foreground">
                  PDF, DOCX up to 10 MB — multiple files supported
                </p>
              </div>

              {fileProgress.length > 0 && (
                <div className="mt-4 space-y-2">
                  {fileProgress.map((fp, i) => (
                    <div
                      key={i}
                      className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm"
                    >
                      <FileStatusIcon status={fp.status} />
                      <span className="flex-1 truncate">{fp.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {fp.status === "pending" && "Waiting..."}
                        {fp.status === "uploading" && "Processing..."}
                        {fp.status === "success" && "Done"}
                        {fp.status === "error" && (
                          <span className="text-destructive" title={fp.error}>
                            {fp.error || "Failed"}
                          </span>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </main>
      </div>
    </div>
  );
}

function FileStatusIcon({ status }: { status: FileStatus }) {
  switch (status) {
    case "pending":
      return <FileText className="size-4 text-muted-foreground" />;
    case "uploading":
      return <Loader2 className="size-4 animate-spin text-primary" />;
    case "success":
      return <CheckCircle2 className="size-4 text-green-600" />;
    case "error":
      return <XCircle className="size-4 text-destructive" />;
  }
}
