package com.personalagent.core.network

import com.personalagent.core.model.ChallengeRequest
import com.personalagent.core.model.LoginChallenge
import com.personalagent.core.model.MeResponse
import com.personalagent.core.model.MobileLoginRequest
import com.personalagent.core.model.MobileLoginResponse
import com.personalagent.core.model.MobileLogoutRequest
import com.personalagent.core.model.SelfServiceCodeRequest
import com.personalagent.core.model.SelfServiceCodeResponse
import com.personalagent.core.model.SelfServiceConfirmRequest
import com.personalagent.core.model.SessionDestination
import com.personalagent.core.model.VerifiedEmailResponse
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST
import retrofit2.http.Path

interface PublicAuthApi {
    @POST("v1/mobile/session/challenge")
    suspend fun challenge(@Body body: ChallengeRequest): LoginChallenge

    @POST("v1/mobile/session/login")
    suspend fun login(@Body body: MobileLoginRequest): MobileLoginResponse

    @POST("v1/mobile/session/logout")
    suspend fun logout(
        @Header("Authorization") authorization: String?,
        @Body body: MobileLogoutRequest,
    ): Response<Unit>

    @POST("v1/mobile/account/{purpose}/code")
    suspend fun sendPublicCode(
        @Path("purpose") purpose: String,
        @Body body: SelfServiceCodeRequest,
    ): SelfServiceCodeResponse

    @POST("v1/mobile/account/{purpose}/confirm")
    suspend fun confirmPublicAccount(
        @Path("purpose") purpose: String,
        @Body body: SelfServiceConfirmRequest,
    ): Response<Unit>
}

interface AuthenticatedAuthApi {
    @GET("v1/me")
    suspend fun me(): MeResponse

    @GET("v1/session/destination")
    suspend fun destination(): SessionDestination

    @GET("v1/account/change/email")
    suspend fun verifiedEmail(): VerifiedEmailResponse

    @POST("v1/account/change/code")
    suspend fun sendChangePasswordCode(@Body body: SelfServiceCodeRequest = SelfServiceCodeRequest()): SelfServiceCodeResponse

    @POST("v1/account/change/confirm")
    suspend fun confirmChangePassword(@Body body: SelfServiceConfirmRequest): Response<Unit>
}
