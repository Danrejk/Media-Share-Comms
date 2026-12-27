package com.fra.mediasharecomms

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Base64OutputStream
import org.json.JSONObject
import java.io.ByteArrayOutputStream

object ShareIntentParser {
    internal const val MAX_SHARED_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB cap for JS bridge transfer
    private const val DEFAULT_BASE64_CAPACITY = 16 * 1024

    private data class SharedFileMeta(
        val displayName: String?,
        val sizeBytes: Long?,
    )

    internal fun isSharedFileSizeAllowed(declaredSize: Long?): Boolean =
        declaredSize == null || declaredSize < 0L || declaredSize <= MAX_SHARED_FILE_BYTES

    internal fun estimateBase64Capacity(rawSize: Long?): Int {
        if (rawSize == null || rawSize <= 0L || rawSize > MAX_SHARED_FILE_BYTES) {
            return DEFAULT_BASE64_CAPACITY
        }
        return (((rawSize + 2L) / 3L) * 4L).toInt()
    }

    fun extractFirstUrl(rawText: String): String? {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return null
        val match = Regex("https?://[^\\s<>\"]+", RegexOption.IGNORE_CASE).find(trimmed)
        return match?.value
    }

    fun parseSendIntent(context: Context, intent: Intent?): JSONObject? {
        if (intent == null || intent.action != Intent.ACTION_SEND) {
            return null
        }
        val mimeType = intent.type ?: ""
        if (mimeType.startsWith("text/")) {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            if (sharedText.isEmpty()) return null
            return JSONObject().apply {
                put("kind", "text")
                put("text", sharedText)
            }
        }

        val streamUri = resolveStreamUri(intent) ?: return null
        return readUriToJson(context, streamUri, mimeType)
    }

    @Suppress("DEPRECATION")
    private fun resolveStreamUri(intent: Intent): Uri? {
        return if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
    }

    private fun readUriToJson(context: Context, uri: Uri, fallbackMime: String): JSONObject? {
        val resolver = context.contentResolver
        val resolvedMime = resolver.getType(uri) ?: fallbackMime.ifBlank { "application/octet-stream" }
        val meta = resolveFileMeta(context, uri)
        if (!isSharedFileSizeAllowed(meta.sizeBytes)) {
            return null
        }
        val fileName = meta.displayName ?: "udostepniony-plik"

        return try {
            resolver.openInputStream(uri)?.use { input ->
                val encodedOut = ByteArrayOutputStream(estimateBase64Capacity(meta.sizeBytes))
                val buf = ByteArray(16 * 1024)
                var total = 0L
                Base64OutputStream(encodedOut, Base64.NO_WRAP or Base64.NO_CLOSE).use { b64Out ->
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        total += read
                        if (total > MAX_SHARED_FILE_BYTES) {
                            return null
                        }
                        b64Out.write(buf, 0, read)
                    }
                }
                val encoded = encodedOut.toString(Charsets.US_ASCII.name())
                JSONObject().apply {
                    put("kind", "file")
                    put("name", fileName)
                    put("mimeType", resolvedMime)
                    put("base64Data", encoded)
                }
            }
        } catch (_: Exception) {
            null
        } catch (_: OutOfMemoryError) {
            null
        }
    }

    private fun resolveFileMeta(context: Context, uri: Uri): SharedFileMeta {
        return try {
            context.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    val name = if (nameIdx >= 0 && !cursor.isNull(nameIdx)) cursor.getString(nameIdx) else null
                    val size = if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) cursor.getLong(sizeIdx) else null
                    SharedFileMeta(displayName = name, sizeBytes = size)
                } else {
                    SharedFileMeta(displayName = null, sizeBytes = null)
                }
            } ?: SharedFileMeta(displayName = null, sizeBytes = null)
        } catch (_: Exception) {
            SharedFileMeta(displayName = null, sizeBytes = null)
        }
    }
}
