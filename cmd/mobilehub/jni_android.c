#include <jni.h>
#include <stddef.h>
#include "_cgo_export.h"

static jstring jstring_from_c_and_free(JNIEnv *env, char *cstr) {
    if (cstr == NULL) {
        return (*env)->NewStringUTF(env, "{\"ok\":false,\"error\":\"null native response\"}");
    }
    jstring result = (*env)->NewStringUTF(env, cstr);
    HydraMobileFreeString(cstr);
    return result;
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativeStart(
    JNIEnv *env,
    jobject thiz,
    jstring jDataDir,
    jstring jWebDistDir,
    jstring jSeedHex,
    jstring jControllerName
) {
    (void)thiz;
    const char *dataDir = jDataDir ? (*env)->GetStringUTFChars(env, jDataDir, NULL) : NULL;
    const char *webDistDir = jWebDistDir ? (*env)->GetStringUTFChars(env, jWebDistDir, NULL) : NULL;
    const char *seedHex = jSeedHex ? (*env)->GetStringUTFChars(env, jSeedHex, NULL) : NULL;
    const char *controllerName = jControllerName ? (*env)->GetStringUTFChars(env, jControllerName, NULL) : NULL;

    char *res = HydraMobileStart(
        (char *)dataDir,
        (char *)webDistDir,
        (char *)seedHex,
        (char *)controllerName
    );

    if (dataDir) (*env)->ReleaseStringUTFChars(env, jDataDir, dataDir);
    if (webDistDir) (*env)->ReleaseStringUTFChars(env, jWebDistDir, webDistDir);
    if (seedHex) (*env)->ReleaseStringUTFChars(env, jSeedHex, seedHex);
    if (controllerName) (*env)->ReleaseStringUTFChars(env, jControllerName, controllerName);

    return jstring_from_c_and_free(env, res);
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativeStop(JNIEnv *env, jobject thiz) {
    (void)thiz;
    return jstring_from_c_and_free(env, HydraMobileStop());
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativePause(JNIEnv *env, jobject thiz) {
    (void)thiz;
    return jstring_from_c_and_free(env, HydraMobilePause());
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativeResume(JNIEnv *env, jobject thiz) {
    (void)thiz;
    return jstring_from_c_and_free(env, HydraMobileResume());
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativeInjectMdns(
    JNIEnv *env,
    jobject thiz,
    jstring jMachineId,
    jstring jName,
    jstring jAddressesCsv,
    jint jPort
) {
    (void)thiz;
    const char *machineId = jMachineId ? (*env)->GetStringUTFChars(env, jMachineId, NULL) : NULL;
    const char *name = jName ? (*env)->GetStringUTFChars(env, jName, NULL) : NULL;
    const char *addressesCsv = jAddressesCsv ? (*env)->GetStringUTFChars(env, jAddressesCsv, NULL) : NULL;

    char *res = HydraMobileInjectMDNS(
        (char *)machineId,
        (char *)name,
        (char *)addressesCsv,
        (int)jPort
    );

    if (machineId) (*env)->ReleaseStringUTFChars(env, jMachineId, machineId);
    if (name) (*env)->ReleaseStringUTFChars(env, jName, name);
    if (addressesCsv) (*env)->ReleaseStringUTFChars(env, jAddressesCsv, addressesCsv);

    return jstring_from_c_and_free(env, res);
}

JNIEXPORT jstring JNICALL
Java_io_hydra_peertransport_HydraMobileNative_nativeRemoveMdns(
    JNIEnv *env,
    jobject thiz,
    jstring jMachineId
) {
    (void)thiz;
    const char *machineId = jMachineId ? (*env)->GetStringUTFChars(env, jMachineId, NULL) : NULL;
    char *res = HydraMobileRemoveMDNS((char *)machineId);
    if (machineId) (*env)->ReleaseStringUTFChars(env, jMachineId, machineId);
    return jstring_from_c_and_free(env, res);
}
