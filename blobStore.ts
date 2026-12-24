import {RecordingId, voxmate} from "@voxmate/voxmate";

const USER_DOOR_BASE = "https://platform.voxmate.com/user/voxlet/";
const DEFAULT_MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

export class BlobStoreError extends Error {
    constructor(override readonly message: string) {
        super(message);
    }
}

export type BlobUploadResult = { blobId: string, sizeBytes: number };

export async function uploadRecordingToBlobStore(recordingId: RecordingId, maxSizeBytes: number = DEFAULT_MAX_UPLOAD_BYTES): Promise<BlobUploadResult> {
    const mimeType = await voxmate.filestore.mime(recordingId);
    const authorized = await door<{ blobId?: string, uploadUrl?: string, denied?: string }>(
        "authorizeUpload", {sizeBytes: maxSizeBytes, mimeType: mimeType});
    if (!authorized.blobId || !authorized.uploadUrl)
        throw new BlobStoreError(authorized.denied ?? "upload not authorized");

    const put = await voxmate.http.uploadResource(authorized.uploadUrl, recordingId, {});
    if (put.code < 200 || put.code >= 300)
        throw new BlobStoreError(`blob upload failed with status ${put.code}`);

    const confirmed = await door<{ confirmed?: boolean, sizeBytes?: number, reason?: string }>(
        "confirmUpload", {blobId: authorized.blobId});
    if (!confirmed.confirmed)
        throw new BlobStoreError(confirmed.reason ?? "upload not confirmed");
    return {blobId: authorized.blobId, sizeBytes: confirmed.sizeBytes ?? 0};
}

export async function getBlobDownloadUrl(blobId: string): Promise<string> {
    const result = await door<{ downloadUrl?: string, denied?: string }>("authorizeDownload", {blobId: blobId}, true);
    if (!result.downloadUrl)
        throw new BlobStoreError(result.denied ?? "download not authorized");
    return result.downloadUrl;
}

export async function deleteBlobFromStore(blobId: string): Promise<boolean> {
    const result = await door<{ deleted?: boolean }>("deleteUpload", {blobId: blobId});
    return result.deleted === true;
}

async function door<T>(verb: string, payload: object, safeToRepeat: boolean = false): Promise<T> {
    const ident = voxmate.system.reflection.getVoxletManifest().ident;
    const response = await voxmate.http.request(
        USER_DOOR_BASE + verb, "POST", JSON.stringify({ident: ident, ...payload}), {}, {safeToRepeat});
    if (response.code < 200 || response.code >= 300 || !response.isValidJson)
        throw new BlobStoreError(`blob store ${verb} failed with status ${response.code}`);
    return JSON.parse(response.content!) as T;
}
