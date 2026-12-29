#include <jni.h>
#include <android/log.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <pthread.h>
#include <string>
#include <unistd.h>
#include <vector>
#include "node.h"

namespace {

const char* ADBTAG = "NAI-ATELIER-NODE";
int pipe_stdout[2] = {-1, -1};
int pipe_stderr[2] = {-1, -1};
bool redirect_started = false;

std::mutex log_mutex;
FILE* log_fp = nullptr;

void write_log_line(int prio, const char* buf, ssize_t len) {
    if (len <= 0) return;
    std::string line(buf, static_cast<size_t>(len));
    if (!line.empty() && line.back() == '\n') {
        line.pop_back();
    }
    __android_log_write(prio, ADBTAG, line.c_str());

    std::lock_guard<std::mutex> lock(log_mutex);
    if (log_fp != nullptr) {
        std::fprintf(log_fp, "%s %s\n", prio == ANDROID_LOG_ERROR ? "[ERR]" : "[OUT]", line.c_str());
        std::fflush(log_fp);
    }
}

void* thread_stderr_func(void*) {
    char buf[2048];
    ssize_t size;
    while ((size = read(pipe_stderr[0], buf, sizeof(buf) - 1)) > 0) {
        buf[size] = '\0';
        write_log_line(ANDROID_LOG_ERROR, buf, size);
    }
    return nullptr;
}

void* thread_stdout_func(void*) {
    char buf[2048];
    ssize_t size;
    while ((size = read(pipe_stdout[0], buf, sizeof(buf) - 1)) > 0) {
        buf[size] = '\0';
        write_log_line(ANDROID_LOG_INFO, buf, size);
    }
    return nullptr;
}

int start_redirecting_stdout_stderr() {
    if (redirect_started) return 0;

    setvbuf(stdout, nullptr, _IONBF, 0);
    if (pipe(pipe_stdout) == -1) return -1;
    dup2(pipe_stdout[1], STDOUT_FILENO);

    setvbuf(stderr, nullptr, _IONBF, 0);
    if (pipe(pipe_stderr) == -1) return -1;
    dup2(pipe_stderr[1], STDERR_FILENO);

    pthread_t t_out;
    pthread_t t_err;
    if (pthread_create(&t_out, nullptr, thread_stdout_func, nullptr) == -1) return -1;
    pthread_detach(t_out);
    if (pthread_create(&t_err, nullptr, thread_stderr_func, nullptr) == -1) return -1;
    pthread_detach(t_err);

    redirect_started = true;
    return 0;
}

} // namespace

extern "C" JNIEXPORT void JNICALL
Java_com_naiatelier_android_NodeRuntime_setEnv(
    JNIEnv* env,
    jobject /* thiz */,
    jstring key,
    jstring value) {
    const char* k = env->GetStringUTFChars(key, nullptr);
    const char* v = env->GetStringUTFChars(value, nullptr);
    if (k != nullptr && v != nullptr) {
        setenv(k, v, 1);
    }
    if (k != nullptr) env->ReleaseStringUTFChars(key, k);
    if (v != nullptr) env->ReleaseStringUTFChars(value, v);
}

extern "C" JNIEXPORT void JNICALL
Java_com_naiatelier_android_NodeRuntime_setLogFile(
    JNIEnv* env,
    jobject /* thiz */,
    jstring path) {
    const char* p = env->GetStringUTFChars(path, nullptr);
    if (p != nullptr) {
        std::lock_guard<std::mutex> lock(log_mutex);
        if (log_fp != nullptr) {
            std::fclose(log_fp);
            log_fp = nullptr;
        }
        log_fp = std::fopen(p, "w");
        env->ReleaseStringUTFChars(path, p);
    }
}

extern "C" JNIEXPORT jint JNICALL
Java_com_naiatelier_android_NodeRuntime_startNodeWithArguments(
    JNIEnv* env,
    jobject /* thiz */,
    jobjectArray arguments) {
    jsize argument_count = env->GetArrayLength(arguments);
    std::vector<std::string> copied_args;
    copied_args.reserve(static_cast<size_t>(argument_count));

    size_t c_arguments_size = 0;
    for (jsize i = 0; i < argument_count; i++) {
        auto j_arg = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char* utf = env->GetStringUTFChars(j_arg, nullptr);
        std::string s = utf ? utf : "";
        if (utf) env->ReleaseStringUTFChars(j_arg, utf);
        env->DeleteLocalRef(j_arg);
        c_arguments_size += s.size() + 1;
        copied_args.push_back(std::move(s));
    }

    // libuv requires all argv strings to live in contiguous memory.
    std::vector<char> args_buffer(c_arguments_size > 0 ? c_arguments_size : 1, '\0');
    std::vector<char*> argv(static_cast<size_t>(argument_count));
    char* cursor = args_buffer.data();

    for (jsize i = 0; i < argument_count; i++) {
        const std::string& arg = copied_args[static_cast<size_t>(i)];
        std::memcpy(cursor, arg.c_str(), arg.size());
        cursor[arg.size()] = '\0';
        argv[static_cast<size_t>(i)] = cursor;
        cursor += arg.size() + 1;
    }

    if (start_redirecting_stdout_stderr() == -1) {
        __android_log_write(ANDROID_LOG_ERROR, ADBTAG, "Failed to redirect stdout/stderr");
    }

    return static_cast<jint>(node::Start(static_cast<int>(argument_count), argv.data()));
}
