package dev.candysweet.datalens.reader

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal sealed interface ResumeRead {
    data object Empty:ResumeRead
    data class Found(val state:LocalResumeState):ResumeRead
    data object Unavailable:ResumeRead
}
internal enum class ResumeWrite { SAVED, PARTIAL, UNAVAILABLE }

/**
 * Only encrypted local resume records are stored. The DTO contains no messages, attachments,
 * provider data, tokens, clipboard, edit commands, or network settings. Emulating the writer
 * as a singleton lets all Android Activity recreations share the one AtomicFile owner.
 */
internal class LocalResumeStorage private constructor(context:Context) {
    private val path by lazy{File(context.noBackupFilesDir,"reader-resume-v1.sealed")}
    private val atomic by lazy{AtomicFile(path)}
    private val ui=Handler(Looper.getMainLooper())
    private val disk=Executors.newSingleThreadExecutor{r->Thread(r,"DataLens-Resume").apply{isDaemon=true}}
    private val turn=ResumeOwner()
    private data class Write(val owner:Long,val state:LocalResumeState,val receipt:(ResumeWrite)->Unit)
    private var pending:Write?=null
    private var queued=false

    // Only the disk owner accesses these.
    private var allowed=false
    private var lastStored:LocalResumeState?=null

    fun claim()=turn.claim()
    fun owns(owner:Long)=turn.owns(owner)

    fun load(owner:Long,deliver:(ResumeRead)->Unit){
        disk.execute{
            if(!owns(owner))return@execute
            val result=runCatching{readState()}.getOrDefault(ResumeRead.Unavailable)
            if(!owns(owner))return@execute
            allowed=result!=ResumeRead.Unavailable
            lastStored=(result as? ResumeRead.Found)?.state
            ui.post{if(owns(owner))deliver(result)}
        }
    }

    fun save(owner:Long,state:LocalResumeState,receipt:(ResumeWrite)->Unit){
        synchronized(turn){
            if(!owns(owner))return
            // A write accepted before an ownership transition is drained before the next cold read.
            // An old view cannot queue an overwrite after a successor has claimed the writer.
            pending=Write(owner,state,receipt)
            if(!queued){queued=true;disk.execute(::drain)}
        }
    }
    private fun drain(){
        while(true){
            val current=synchronized(turn){
                val next=pending
                pending=null
                if(next==null)queued=false
                next
            } ?: return
            val result=if(!allowed)ResumeWrite.UNAVAILABLE else
                runCatching{writeState(current.state)}.getOrDefault(ResumeWrite.UNAVAILABLE)
            ui.post{if(owns(current.owner))current.receipt(result)}
        }
    }

    private fun readPacked():ByteArray? {
        val input=try{atomic.openRead()}catch(e:FileNotFoundException){
            if(path.exists() || File(path.path+".bak").exists())throw e
            // A .new alone was never committed; do not adopt it or block all future explicit writes.
            return null
        }
        return input.use{
            val out=ByteArrayOutputStream(4_096)
            val buffer=ByteArray(4_096)
            while(true){
                val n=it.read(buffer)
                if(n<0)break
                require(n<=LOCAL_RESUME_MAX_BYTES+64-out.size())
                out.write(buffer,0,n)
            }
            out.toByteArray()
        }
    }
    private fun key(create:Boolean):SecretKey? {
        val store=KeyStore.getInstance("AndroidKeyStore").apply{load(null)}
        val existing=store.getKey(ALIAS,null)
        if(existing!=null)return existing as? SecretKey
        if(!create)return null
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore").apply{
            init(KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .setKeySize(256).build())
        }.generateKey()
    }
    private fun readState():ResumeRead {
        val packed=readPacked() ?: return ResumeRead.Empty
        if(packed.size<HEADER.size+IV_LENGTH+16 || HEADER.indices.any{packed[it]!=HEADER[it]})return ResumeRead.Unavailable
        val trustedKey=key(false) ?: return ResumeRead.Unavailable
        val gs=GCMParameterSpec(128,packed,HEADER.size,IV_LENGTH)
        val start=HEADER.size+IV_LENGTH
        val cipher=Cipher.getInstance("AES/GCM/NoPadding").apply{
            init(Cipher.DECRYPT_MODE,trustedKey,gs)
            updateAAD(HEADER)
        }
        val plain=cipher.doFinal(packed,start,packed.size-start)
        return try{decodeLocalResume(plain)?.let{ResumeRead.Found(it)} ?: ResumeRead.Unavailable}finally{plain.fill(0)}
    }
    private fun writeState(new:LocalResumeState):ResumeWrite {
        val normalized=normalizeLocalResume(new)
        val success=if(normalized.partial)ResumeWrite.PARTIAL else ResumeWrite.SAVED
        if(normalized==lastStored)return success
        val plain=encodeLocalResume(normalized) ?: return ResumeWrite.UNAVAILABLE
        val packed=try {
            val trustedKey=key(true) ?: return ResumeWrite.UNAVAILABLE
            val cipher=Cipher.getInstance("AES/GCM/NoPadding").apply{
                init(Cipher.ENCRYPT_MODE,trustedKey)
                updateAAD(HEADER)
            }
            val iv=cipher.iv
            require(iv.size==IV_LENGTH)
            HEADER+iv+cipher.doFinal(plain)
        }finally{plain.fill(0)}
        val output=atomic.startWrite()
        try{
            output.write(packed)
            output.fd.sync() // Fail before rename if the ciphertext couldn't be synced.
            atomic.finishWrite(output)
        }catch(e:Exception){
            atomic.failWrite(output)
            throw e
        }
        // Android AtomicFile can internally log I/O failures; only show a receipt for an exact readback.
        if(readPacked()?.contentEquals(packed)!=true)return ResumeWrite.UNAVAILABLE
        lastStored=normalized
        return success
    }

    companion object {
        private const val ALIAS="datalens.reader.fixtures.local-resume.v1"
        private const val IV_LENGTH=12
        private val HEADER=byteArrayOf(0x44,0x4C,0x52,0x01)
        private var instance:LocalResumeStorage?=null
        @Synchronized fun obtain(context:Context)=instance ?: LocalResumeStorage(context.applicationContext).also{instance=it}
    }
}
